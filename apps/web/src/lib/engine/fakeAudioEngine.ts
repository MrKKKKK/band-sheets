/**
 * The D5 engine commands in memory for the audio page and the workspace
 * transport (#231): `fakeEngine.ts` plus saved settings, a moving transport
 * and a failing `setAudio`.
 */
import { createFakeMidiEdit, type FakeMidiEdit } from './fakeMidiEdit';
import {
  FAKE_HELLO,
  fakeBlobPeaks,
  fakeNotes,
  withTrackMidi,
  fakeMeters,
  editorOf,
  fakeStateName,
  sameEditor,
} from './fakeEngine';
import {
  DEFAULT_AUDIO_SETTINGS,
  latencyOffsetFor,
  type AudioSettings,
  type EngineCommands,
  type EngineDevices,
  type EngineMeters,
  type EngineMethod,
  type EngineStatus,
  type InsertEditor,
  type LatencyMeasured,
  type SendMeters,
  type SendSettings,
} from './engine';
import { chosenInput } from './audioSettings';
import type { RecordStopped, WantedMidi, WantedTake } from './takes';
import type { LoudnessMeasured } from './balance';

export const FAKE_DEVICES: EngineDevices = {
  outputs: [
    {
      id: 'out-realtek',
      name: 'スピーカー (Realtek(R) Audio)',
      isDefault: true,
      sampleRates: [44100, 48000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['f32'],
    },
    {
      id: 'out-ur22c',
      name: 'Steinberg UR22C',
      isDefault: false,
      sampleRates: [44100, 48000, 96000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['i32', 'i16'],
    },
  ],
  inputs: [
    {
      id: 'in-ur22c',
      name: 'Steinberg UR22C',
      isDefault: false,
      sampleRates: [44100, 48000, 96000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['i32'],
      exclusive: { channels: 6, sampleRate: 48000 },
    },
    {
      id: 'in-array',
      name: 'マイク配列 (内蔵)',
      isDefault: true,
      sampleRates: [48000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['f32'],
    },
  ],
};

export interface FakeAudioEngine extends EngineCommands {
  midiEdit: FakeMidiEdit;
  calls: { method: EngineMethod; params?: Record<string, unknown> }[];
  /** Every `setAudio`, in order. */
  saved: AudioSettings[];
  /** Merges into what `status()` answers next. */
  set(over: Partial<EngineStatus>): void;
  /**
   * Moves the playing transport on, over the end into the next song when
   * one is reserved (`transport.next`, #240).
   */
  advance(seconds: number): void;
  /** The song that ended rings no longer. */
  ringOut(): void;
  /** Makes the next `setAudio` fail with this message. */
  failNextSet(message: string): void;
  /** `recordStart` / `recordStop` calls, in order. */
  records: ('start' | 'stop')[];
  /** The channels of each take each `recordStart` asked for. */
  recordChannels: number[][][];
  /** The MIDI tracks each `recordStart` asked for (D11). */
  recordMidi: WantedMidi[][];
  /** How each `recordStart` goes over the loop; null = it does not. */
  recordLoops: ({ overdub: boolean } | null)[];
  /** A key pressed (velocity 0: let go) on `device` at the playhead. */
  playNote(device: string, key: number, velocity: number): void;
  /** Ports `recordStart` does not find. */
  awayPorts: Set<string>;
  /** What the next `recordStop` answers (else a take of the time played). */
  nextStop(answer: RecordStopped | Error): void;
  /** Ends the count-in of a take or a play (the fake starts counting in). */
  countInDone(): void;
  /** The take reaches its limit: the transport stops, the take waits. */
  reachLimit(): void;
  /** The take's file cannot be written on. */
  failWriting(): void;
  /**
   * What the next `measureLatency` answers (else 12.3 ms found 8 / 8); a
   * result that counts is kept for the setup chosen then, like the desktop.
   */
  nextMeasure(answer: LatencyMeasured | Error): void;
  /** `monitorInput` calls, in order. */
  monitors: boolean[];
  /** `setSend` calls, in order (D8-4). */
  sends: { settings: SendSettings; on?: boolean }[];
  /** How the bridge is doing once on (else `checking`). */
  setSending(over: Partial<SendMeters>): void;
  /** Makes the next `setSend` fail with this message. */
  failNextSend(message: string): void;
  /** What the next `pickBridge` gives (else cancelled). */
  nextPick(answer: string | Error): void;
  /** `insertState` calls, in order (D7-3b). */
  stateCalls: InsertEditor[];
  /** Closes an open plugin window as its × does (it leaves `editors`). */
  closeEditor(who: InsertEditor): void;
  /**
   * A plugin's settings change in its window: the meters' `unsaved` lists
   * it until `insertState` stores it (D7-3b).
   */
  changeInsert(who: InsertEditor): void;
  /**
   * What the next `loudness.measure` answers (D7-4; else −24 LUFS for
   * every part set and −18 for the track of every clip named).
   */
  nextLoudness(answer: LoudnessMeasured | Error): void;
}

export function createFakeAudioEngine(
  options: {
    status?: Partial<EngineStatus>;
    settings?: AudioSettings;
    devices?: EngineDevices;
    /** The SYNCROOM bridge found (default none). */
    bridge?: string | null;
  } = {},
): FakeAudioEngine {
  const devices = options.devices ?? FAKE_DEVICES;
  let settings = options.settings ?? DEFAULT_AUDIO_SETTINGS;
  let failSet: string | null = null;
  let bridge = options.bridge ?? null;
  let picked: string | Error | null = null;
  let failSend: string | null = null;
  let sending: SendMeters = { bridge: 'checking', peak: 0, reduction: 0 };
  /** The status with the sending in its meters, while it is on. */
  const answer = (s: EngineStatus): EngineStatus =>
    s.send === 'on' && s.state === 'running' && s.meters
      ? { ...s, meters: { ...s.meters, send: { ...sending } } }
      : s;
  const sends: FakeAudioEngine['sends'] = [];
  let loudness: LoudnessMeasured | Error | null = null;
  const partsSet = new Set<string>();
  const clipTracks = new Map<string, string>();
  let state: EngineStatus = {
    state: 'stopped',
    hello: null,
    meters: null,
    lastExit: null,
    crashes: 0,
    restartMs: null,
    ...options.status,
  };
  const hello = () => {
    const out =
      devices.outputs.find((d) => d.id === settings.output) ??
      devices.outputs.find((d) => d.isDefault);
    return {
      ...FAKE_HELLO,
      device: out?.name ?? FAKE_HELLO.device,
      outputId: out?.id ?? null,
      sampleRate: settings.sampleRate ?? out?.defaultSampleRate ?? 48000,
      format: out?.formats[0] ?? 'f32',
      fallback: settings.output !== null && out?.id !== settings.output,
      requestedBufferFrames: settings.bufferFrames,
      bufferFrames: settings.bufferFrames,
    };
  };
  const meters = () =>
    state.meters ??
    ({
      ...fakeMeters({ bufferFrames: settings.bufferFrames ?? 480 }),
      underruns10m: 0,
      click: false,
      loop: null,
    } as NonNullable<EngineStatus['meters']>);
  const running = (): EngineStatus => ({
    ...state,
    state: 'running',
    hello: state.hello ?? hello(),
    meters: meters(),
  });
  const calls: FakeAudioEngine['calls'] = [];
  const saved: AudioSettings[] = [];
  const records: FakeAudioEngine['records'] = [];
  const recordChannels: FakeAudioEngine['recordChannels'] = [];
  const recordMidi: FakeAudioEngine['recordMidi'] = [];
  const recordLoops: FakeAudioEngine['recordLoops'] = [];
  // Seconds the transport went on, also while it goes round a loop.
  let clock = 0;
  const loopSeconds = (loop: { startBar: number; endBar: number }) =>
    [loop.startBar, loop.endBar].map((bar) => ((bar - 1) * 4 * 60) / bpm);
  const awayPorts = new Set<string>();
  let played: [string, number, number, number][] = [];
  let bpm = 120;
  let recordedTakes: WantedTake[] = [];
  let stopAnswer: RecordStopped | Error | null = null;
  let measureAnswer: LatencyMeasured | Error | null = null;
  const monitors: boolean[] = [];
  const stateCalls: InsertEditor[] = [];
  const closeEditor = (who: InsertEditor) => {
    state = {
      ...state,
      editors: (state.editors ?? []).filter((e) => !sameEditor(e, who)),
    };
  };
  const unsaved = new Map<string, InsertEditor>();
  const showUnsaved = () => {
    const out: Record<string, Record<string, string[]>> = {};
    for (const who of unsaved.values()) {
      const chain =
        who.kind === 'master' ? 'master' : `${who.kind}:${who.id ?? ''}`;
      const project = (out[who.project] ??= {});
      (project[chain] ??= []).push(who.insert);
    }
    state = {
      ...state,
      meters: { ...(state.meters ?? meters()), unsaved: out },
    };
  };
  const unsavedKey = (who: InsertEditor) =>
    `${who.project}/${who.kind}:${who.id ?? ''}/${who.insert}`;
  // The songs (#240): what each project is, and the reserved end.
  const songs: NonNullable<EngineMeters['songs']> = {};
  const standby = new Map<string, number>();
  let endTick: number | null = null;
  const setSongs = () => setMeters({ songs: { ...songs } });
  let takeFrom = 0;
  const setMeters = (over: Partial<NonNullable<EngineStatus['meters']>>) => {
    state = {
      ...state,
      meters: { ...meters(), unsaved: state.meters?.unsaved, ...over },
    };
  };
  return {
    calls,
    saved,
    records,
    recordChannels,
    recordMidi,
    recordLoops,
    awayPorts,
    playNote: (device, key, velocity) => {
      played.push([device, clock * 1e6, key, velocity]);
    },
    nextStop: (answer) => {
      stopAnswer = answer;
    },
    countInDone: () => {
      if (meters().countIn) setMeters({ playing: true, countIn: null });
      const r = meters().recording;
      if (!r) return;
      takeFrom = clock;
      setMeters({
        playing: true,
        recording: { ...r, countingIn: false, started: true },
      });
    },
    monitors,
    nextLoudness: (answer) => {
      loudness = answer;
    },
    nextMeasure: (answer) => {
      measureAnswer = answer;
    },
    measureLatency: async () => {
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      const answer: LatencyMeasured | Error = measureAnswer ?? {
        offsetMs: 12.3,
        spreadMs: 0.8,
        found: 8,
        clicks: 8,
        input: 'マイク配列 (内蔵)',
        inputId: 'in-array',
      };
      measureAnswer = null;
      if (answer instanceof Error) throw answer;
      if ('offsetMs' in answer) {
        const kept = (settings.latencyOffsets ?? []).filter(
          (o) =>
            latencyOffsetFor({ ...settings, latencyOffsets: [o] }) === null,
        );
        settings = {
          ...settings,
          latencyOffsets: [
            ...kept,
            {
              output: settings.output,
              input: settings.input,
              bufferFrames: settings.bufferFrames,
              inputMode: settings.inputMode ?? 'shared',
              ms: answer.offsetMs,
            },
          ],
        };
      }
      return answer;
    },
    peaks: async (blob) => {
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      return fakeBlobPeaks(blob);
    },
    level: async () => {
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      return { peak: -7.3 };
    },
    mergeMidi: async (over, _add, at) => ({
      blob: `${'e'.repeat(64)}.mid`,
      len: Math.max(over.len, at + 960),
      added: 38,
    }),
    midiNotes: async () => ({ notes: fakeNotes() }),
    midiEdit: createFakeMidiEdit(async () => ({ notes: fakeNotes() })),
    sends,
    setSending: (over) => {
      sending = { ...sending, ...over };
    },
    failNextSend: (message) => {
      failSend = message;
    },
    nextPick: (answer) => {
      picked = answer;
    },
    // Like the desktop's: works while the engine is not running.
    setSend: async (next, on) => {
      sends.push({ settings: next, on });
      if (failSend) {
        const message = failSend;
        failSend = null;
        throw new Error(message);
      }
      settings = { ...settings, send: next };
      const use = on ?? (state.send ?? 'off') !== 'off';
      state = { ...state, send: !use ? 'off' : bridge ? 'on' : 'missing' };
      return { bridge: !use ? null : bridge ? 'checking' : 'missing' };
    },
    sendBridge: async () => ({ path: bridge }),
    pickBridge: async () => {
      const answer = picked;
      picked = null;
      if (answer instanceof Error) throw answer;
      bridge = answer ?? bridge;
      return { path: bridge };
    },
    stateCalls,
    closeEditor,
    changeInsert: (who) => {
      unsaved.set(unsavedKey(who), who);
      showUnsaved();
    },
    insertState: async (who) => {
      stateCalls.push(who);
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      if (unsaved.delete(unsavedKey(who))) showUnsaved();
      return { state: fakeStateName(stateCalls.length), bytes: 10 };
    },
    monitorInput: async (on) => {
      monitors.push(on);
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      setMeters({
        input: on
          ? { peak: 0.25, clipped: false, channels: [0.25, 0.05] }
          : null,
      });
      return on ? { inputRate: 48000, input: 'マイク配列 (内蔵)' } : {};
    },
    reachLimit: () => {
      const r = meters().recording;
      if (!r) return;
      setMeters({ playing: false, recording: { ...r, limited: true } });
    },
    failWriting: () => {
      const r = meters().recording;
      if (!r) return;
      setMeters({ playing: false, recording: { ...r, failed: true } });
    },
    recordStart: async (takes, midi = [], loop = null) => {
      records.push('start');
      recordChannels.push(takes.map((t) => t.channels));
      recordMidi.push(midi);
      recordLoops.push(loop);
      played = [];
      const m = meters();
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      if (m.playing || m.recording) throw new Error('playing: stop first');
      const away = midi.find((x) => awayPorts.has(x.device));
      if (away) throw new Error(`no MIDI input: ${away.device}`);
      if (loop && (takes.length > 0 || !m.loop))
        throw new Error('no loop is set');
      const from = loop && m.loop ? loopSeconds(m.loop)[0] : m.seconds;
      const tick = Math.round(from * (bpm / 60) * 960);
      const input = chosenInput(devices.inputs, settings);
      const alone = settings.inputMode === 'exclusive';
      // The desktop's words for the engine's fault.
      if (alone && !input) throw new Error('input absent: not connected');
      const channels = input?.channels ?? 2;
      const missing = takes
        .flatMap((t) => t.channels)
        .filter((c) => c < 1 || c > channels);
      const oneMono = takes.length === 1 && takes[0].channels.length === 1;
      const channelFallback = missing.length > 0 && oneMono && !alone;
      if (missing.length > 0 && !channelFallback)
        throw new Error(`input noChannel: ${missing.join(', ')}`);
      recordedTakes = channelFallback ? [{ channels: [1] }] : takes;
      setMeters({
        seconds: from,
        recording: {
          pass: loop ? 1 : null,
          tick,
          countingIn: true,
          started: false,
          dropped: 0,
          limited: false,
        },
      });
      if (takes.length === 0) return { tick, takes: [] };
      return {
        tick,
        inputRate: 48000,
        input: input?.name ?? 'マイク配列 (内蔵)',
        inputId: input?.id ?? null,
        fallback: settings.input !== null && input?.id !== settings.input,
        channelFallback,
        takes: recordedTakes,
      };
    },
    setTrackInput: async (song, track, channel, stereo = false) => {
      const kept = (settings.trackInputs ?? []).filter(
        (t) => t.song !== song || t.track !== track,
      );
      settings = {
        ...settings,
        trackInputs:
          channel !== null && (channel > 1 || stereo)
            ? [...kept, { song, track, channel, ...(stereo ? { stereo } : {}) }]
            : kept,
      };
      return settings;
    },
    recordedMidi: async (after) => {
      const midi = recordMidi.at(-1) ?? [];
      const m = meters();
      if (!m.recording || midi.length === 0) return null;
      const devices = [...new Set(midi.map((x) => x.device))];
      return {
        now: clock * 1e6,
        next: played.length,
        tracks: midi.map(({ track, device }) => ({
          track,
          device: devices.indexOf(device),
        })),
        notes: played
          .slice(after)
          .map(([device, ...note]) => [devices.indexOf(device), ...note]),
      };
    },
    setTrackMidi: async (song, track, device, live) => {
      settings = withTrackMidi(settings, song, track, device, live);
      return settings;
    },
    recordStop: async () => {
      records.push('stop');
      const m = meters();
      if (!m.recording) throw new Error('not recording');
      setMeters({ playing: false, recording: null });
      const answer = stopAnswer;
      stopAnswer = null;
      if (answer instanceof Error) throw answer;
      if (answer) return answer;
      if (!m.recording.started) return { cancelled: true };
      const seconds = Math.max(0.5, clock - takeFrom);
      const { pass } = m.recording;
      const overdub = recordLoops.at(-1)?.overdub;
      const [loopFrom, loopTo] = m.loop ? loopSeconds(m.loop) : [0, 0];
      const lap = Math.round((loopTo - loopFrom) * (bpm / 60) * 960);
      const audio = recordedTakes.length > 0;
      const midi = recordMidi.at(-1) ?? [];
      return {
        rate: audio ? 48000 : 0,
        in: audio ? 96000 : 0,
        len: audio ? Math.round(seconds * 48000) : 0,
        tick: m.recording.tick,
        dropped: 0,
        limited: false,
        measured: latencyOffsetFor(settings) !== null,
        takes: recordedTakes.map(({ channels }, i) => ({
          blob: `${(0xef - i).toString(16).repeat(32)}.wav`,
          channels,
        })),
        ...(midi.length > 0 && {
          midi: {
            len: pass ? lap : Math.round(seconds * (bpm / 60) * 960),
            ...(pass ? { passes: pass } : {}),
            measured: latencyOffsetFor(settings) !== null,
            tracks: midi.map(({ track, sound, kit }, i) => ({
              track,
              ...(pass && !overdub
                ? {
                    passes: Array.from({ length: pass }, (_, n) => ({
                      pass: n + 1,
                      blob: `${(0xa1 + 16 * i + n).toString(16).repeat(32)}.mid`,
                    })),
                  }
                : {
                    blob: `${(0xd1 + i).toString(16).repeat(32)}.mid`,
                    ...(pass ? { laid: pass } : {}),
                  }),
              ...(sound === 'drums' && !kit ? { kit: 'ad5' } : {}),
            })),
          },
        }),
      };
    },
    set: (o) => {
      state = { ...state, ...o };
    },
    advance: (seconds) => {
      const m = meters();
      if (!m.playing) return;
      clock += seconds;
      const to = m.seconds + seconds;
      if (m.recording?.pass && m.loop) {
        const [from, end] = loopSeconds(m.loop);
        const laps = Math.floor((to - from) / (end - from));
        setMeters({
          seconds: to - laps * (end - from),
          recording: { ...m.recording, pass: m.recording.pass + laps },
        });
        return;
      }
      const end = endTick === null ? null : (endTick / 960) * (60 / bpm);
      const next = Object.keys(songs).find((id) => songs[id] === 'next');
      if (end === null || !next || m.loop || m.seconds >= end || to < end) {
        setMeters({ seconds: to });
        return;
      }
      for (const id of Object.keys(songs))
        if (songs[id] === 'current') songs[id] = 'ringing';
      songs[next] = 'current';
      bpm = standby.get(next) ?? bpm;
      standby.delete(next);
      endTick = null;
      setMeters({ seconds: to - end, songs: { ...songs } });
    },
    ringOut: () => {
      for (const id of Object.keys(songs))
        if (songs[id] === 'ringing') songs[id] = 'ended';
      setSongs();
    },
    failNextSet: (message) => {
      failSet = message;
    },
    start: async () => {
      if (state.state !== 'down') state = running();
      return answer(state);
    },
    // Gives a stopped bridge another go, like the desktop's.
    restart: async () => {
      state = running();
      if (state.send === 'crashed') state = { ...state, send: 'on' };
      return answer(state);
    },
    status: async () => answer(state),
    // Like the desktop's: the device list and a change need a running engine.
    devices: async () => {
      if (state.state !== 'running') {
        throw new Error('the engine is not running');
      }
      return devices;
    },
    audioSettings: async () => settings,
    setAudio: async (next) => {
      if (state.state !== 'running') {
        throw new Error('the engine is not running');
      }
      if (failSet) {
        const message = failSet;
        failSet = null;
        throw new Error(message);
      }
      // Only the measurement changes the offsets.
      settings = {
        ...next,
        latencyOffsets: settings.latencyOffsets,
        trackInputs: settings.trackInputs,
        trackMidi: settings.trackMidi,
        send: settings.send,
      };
      saved.push(next);
      const m = meters();
      state = {
        ...running(),
        hello: hello(),
        meters: {
          ...m,
          playing: false,
          bufferFrames: next.bufferFrames ?? 480,
        },
      };
      return state;
    },
    call: async (method, params) => {
      calls.push({ method, params });
      if (state.state !== 'running') {
        throw new Error('the engine is not running');
      }
      const p = params ?? {};
      if (method === 'send.talk') {
        sending = { ...sending, talk: Boolean(p.on) };
        return { talk: Boolean(p.on) };
      }
      if (method === 'transport.play') {
        const beats = Number(p.countIn ?? 0);
        setMeters({ playing: beats === 0, countIn: beats || null });
      }
      if (method === 'transport.stop')
        setMeters({ playing: false, countIn: null });
      if (method === 'transport.seek') {
        setMeters({ seconds: Number(p.seconds ?? 0) });
      }
      if (method === 'transport.click') setMeters({ click: Boolean(p.on) });
      if (method === 'transport.tempo') bpm = Number(p.bpm ?? bpm);
      if (method === 'project.set') {
        const id = String(p.id);
        if (p.standby) {
          const taken = Object.keys(songs).some(
            (o) => o !== id && songs[o] !== 'current',
          );
          if (taken || songs[id] === 'current')
            throw new Error('another song waits or rings: remove it first');
          songs[id] ??= 'waiting';
          standby.set(id, Number(p.bpm));
        } else songs[id] ??= 'current';
        setSongs();
      }
      if (method === 'transport.next') {
        const id = p.project === null ? null : String(p.project);
        if (id !== null && !standby.has(id))
          throw new Error(`${id} does not wait`);
        for (const o of standby.keys())
          songs[o] = o === id ? 'next' : 'waiting';
        endTick = id === null ? null : Number(p.endTick);
        setSongs();
      }
      // A removed project's plugins go, with their changes.
      if (method === 'project.remove') {
        delete songs[String(p.id)];
        if (standby.delete(String(p.id))) endTick = null;
        setSongs();
        const prefix = `${String(p.id)}\u0000`;
        for (const key of [...partsSet])
          if (key.startsWith(prefix)) partsSet.delete(key);
        clipTracks.clear();
        for (const [key, who] of unsaved) {
          if (who.project === p.id) unsaved.delete(key);
        }
        showUnsaved();
      }
      if (method === 'transport.loop') {
        setMeters({
          loop: p.on
            ? {
                startBar: Number(p.startBar ?? 1),
                endBar: Number(p.endBar ?? 2),
              }
            : null,
        });
      }
      if (method === 'insert.set') {
        // Every plugin loads (D7-3), as the desktop answers.
        const list = (p.inserts ?? []) as { id: string; bypass?: boolean }[];
        return {
          inserts: list.map((i) => ({
            id: i.id,
            state: i.bypass ? 'bypassed' : 'running',
          })),
        };
      }
      if (method === 'part.set' || method === 'part.remove') {
        const key = `${String(p.project)}\u0000${String(p.id)}`;
        if (method === 'part.set') partsSet.add(key);
        else partsSet.delete(key);
      }
      if (method === 'clip.set' && typeof p.track === 'string')
        clipTracks.set(String(p.id), p.track);
      if (method === 'clip.remove') clipTracks.delete(String(p.id));
      if (method === 'midi.set') return { waiting: [], failed: [] };
      if (method === 'loudness.measure') {
        const answer = loudness;
        loudness = null;
        if (answer instanceof Error) throw answer;
        if (answer) return answer;
        const prefix = `${String(p.project)}\u0000`;
        const tracks: Record<string, number> = {};
        for (const id of (p.clips ?? []) as string[]) {
          const track = clipTracks.get(id);
          if (track) tracks[track] = -18;
        }
        return {
          parts: Object.fromEntries(
            [...partsSet]
              .filter((k) => k.startsWith(prefix))
              .map((k) => [k.slice(prefix.length), -24]),
          ),
          tracks,
          errors: [],
        } satisfies LoudnessMeasured;
      }
      if (method === 'insert.editor') {
        const who = editorOf(p);
        closeEditor(who);
        if (p.open)
          state = { ...state, editors: [...(state.editors ?? []), who] };
        return { open: Boolean(p.open) };
      }
      return {};
    },
  };
}
