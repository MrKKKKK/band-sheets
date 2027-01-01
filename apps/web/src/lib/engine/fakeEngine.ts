/** The `engine_*` commands in memory, for tests and stories. */
import { createFakeMidiEdit, type FakeMidiEdit } from './fakeMidiEdit';
import {
  DEFAULT_AUDIO_SETTINGS,
  type AudioSettings,
  type BlobNote,
  type BlobPeaks,
  type EngineDevices,
  type EngineCommands,
  type EngineHello,
  type EngineMeters,
  type EngineMethod,
  type InsertEditor,
  type EngineStatus,
} from './engine';

export const FAKE_HELLO: EngineHello = {
  name: 'ice-engine',
  version: '0.1.0',
  protocol: 2,
  host: 'Wasapi',
  device: 'スピーカー (Realtek(R) Audio)',
  sampleRate: 48000,
  channels: 2,
  bufferFrames: null,
  outputId: 'out-speakers',
  format: 'f32',
  requestedBufferFrames: null,
  fallback: false,
  error: null,
  maxProjects: 8,
};

/** Two outputs (one name repeated, as Windows does) and one input. */
export const FAKE_DEVICES: EngineDevices = {
  outputs: [
    {
      id: 'out-speakers',
      name: 'スピーカー (Realtek(R) Audio)',
      isDefault: true,
      sampleRates: [48000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['f32'],
    },
    {
      id: 'out-line-1',
      name: 'ライン (USB Audio)',
      isDefault: false,
      sampleRates: [44100],
      defaultSampleRate: 44100,
      channels: 2,
      formats: ['f32'],
    },
    {
      id: 'out-line-2',
      name: 'ライン (USB Audio)',
      isDefault: false,
      sampleRates: [96000],
      defaultSampleRate: 96000,
      channels: 2,
      formats: ['i24'],
    },
  ],
  inputs: [
    {
      id: 'in-mic',
      name: 'マイク (Realtek(R) Audio)',
      isDefault: true,
      sampleRates: [48000],
      defaultSampleRate: 48000,
      channels: 2,
      formats: ['f32'],
    },
  ],
};

/** A part as the fake engine holds it (`part.set` / `part.mix`). */
export interface FakePart {
  instrument: string;
  notes: unknown[];
  mute: boolean;
  gain: number;
}

export interface FakeEngine extends EngineCommands {
  midiEdit: FakeMidiEdit;
  /** Each project's parts by id. */
  parts: Record<string, Record<string, FakePart>>;
  /** Each project's clips by id: the `clip.set` params (D6-2). */
  clips: Record<string, Record<string, Record<string, unknown>>>;
  /** Each project's MIDI tracks by id: the `midi.set` params (D11). */
  midi: Record<string, Record<string, Record<string, unknown>>>;
  /** Each project's channels by `<kind>:<id>`: the `channel.set` params (D7-1). */
  channels: Record<string, Record<string, Record<string, unknown>>>;
  /** Each project's chains by `<kind>:<id>` / `master`: the inserts `insert.set` sent (D7-3). */
  inserts: Record<string, Record<string, Record<string, unknown>[]>>;
  /** Plugins (`vst3:…` / `clap:…`) this device lacks: `insert.set` answers `missing` for them. */
  missingPlugins: Set<string>;
  /** Plugins that fail to load (`failed`). */
  failingPlugins: Set<string>;
  /** `insert.editor` params, in order. */
  editors: Record<string, unknown>[];
  /** `insertState` calls, in order (D7-3b). */
  stateCalls: InsertEditor[];
  /**
   * Closes an open editor as its window's × does: it leaves the status'
   * `editors` (the desktop's `engine.editor` notification).
   */
  closeEditor(who: InsertEditor): void;
  /**
   * Blobs not in the sync folder yet: `clip.set` answers `{waiting: true}`
   * for them, `midi.set` names their clips in `waiting`, and `insert.set` `waiting` for an insert whose state is one,
   * like the desktop. Delete one to let it arrive.
   */
  missingBlobs: Set<string>;
  /** `peaks` calls (blobs), in order. */
  peakCalls: string[];
  /** Every call, in order. */
  calls: { method: EngineMethod; params?: Record<string, unknown> }[];
  /** Sets what `status()` answers next (merged). */
  set(over: Partial<EngineStatus>): void;
}

/** `settings` with a MIDI track's port kept as the desktop does. */
export function withTrackMidi(
  settings: AudioSettings,
  song: string,
  track: string,
  device: string | null,
  live = (settings.trackMidi ?? []).some(
    (x) => x.song === song && x.track === track && x.live,
  ),
): AudioSettings {
  const kept = (settings.trackMidi ?? []).filter(
    (x) => x.song !== song || x.track !== track,
  );
  return {
    ...settings,
    trackMidi:
      device === null
        ? kept
        : [...kept, { song, track, device, ...(live ? { live } : {}) }],
  };
}

/** Made-up notes of a MIDI clip's file: `bars` bars of eighths, C3 … G3. */
export function fakeNotes(bars = 8): BlobNote[] {
  return Array.from({ length: bars * 8 }, (_, i) => [
    i * 480,
    400,
    [60, 64, 67, 64][i % 4],
    100,
  ]);
}

/**
 * Made-up peaks of a blob (D6-3): `seconds` of audio at 48 kHz, a peak per
 * 10 ms, swelling and fading once a second (the blob's first character
 * shifts it, so two blobs look different).
 */
export function fakeBlobPeaks(blob: string, seconds = 8): BlobPeaks {
  const rate = 48000;
  const every = 480;
  const count = seconds * 100;
  const shift = blob.charCodeAt(0) || 0;
  let text = '';
  for (let i = 0; i < count; i++) {
    const swell = Math.abs(Math.sin(((i + shift) / 100) * Math.PI));
    text += String.fromCharCode(Math.round(40 + swell * 200));
  }
  return { rate, frames: count * every, every, peaks: btoa(text) };
}

/** The made-up `<sha256>.state` name of the n-th state the fake stores. */
export function fakeStateName(n: number): string {
  return `${n.toString(16).padStart(64, '0')}.state`;
}

/** The insert an `insert.editor` call names. */
export function editorOf(params?: Record<string, unknown>): InsertEditor {
  const kind = String(params?.kind) as InsertEditor['kind'];
  return {
    project: String(params?.project ?? ''),
    kind,
    ...(kind === 'master' ? {} : { id: String(params?.id) }),
    insert: String(params?.insert),
  };
}

/** Whether two open windows are one insert's. */
export function sameEditor(a: InsertEditor, b: InsertEditor): boolean {
  return (
    a.project === b.project &&
    a.kind === b.kind &&
    (a.id ?? '') === (b.id ?? '') &&
    a.insert === b.insert
  );
}

export function fakeMeters(over: Partial<EngineMeters> = {}): EngineMeters {
  return {
    playing: false,
    seconds: 0,
    callbacks: 0,
    bufferFrames: 480,
    underruns: 0,
    underruns10m: 0,
    outputLost: false,
    click: false,
    loop: null,
    master: [0, 0],
    projects: {},
    parts: {},
    ...over,
  };
}

export function createFakeEngine(over: Partial<EngineStatus> = {}): FakeEngine {
  let state: EngineStatus = {
    state: 'stopped',
    hello: null,
    meters: null,
    lastExit: null,
    crashes: 0,
    restartMs: null,
    ...over,
  };
  const running = (): EngineStatus => ({
    ...state,
    state: 'running',
    hello: state.hello ?? FAKE_HELLO,
    meters: state.meters ?? fakeMeters(),
  });
  const calls: FakeEngine['calls'] = [];
  const parts: FakeEngine['parts'] = {};
  const clips: FakeEngine['clips'] = {};
  const midi: FakeEngine['midi'] = {};
  const channels: FakeEngine['channels'] = {};
  const inserts: FakeEngine['inserts'] = {};
  const missingPlugins = new Set<string>();
  const failingPlugins = new Set<string>();
  const editors: Record<string, unknown>[] = [];
  const stateCalls: InsertEditor[] = [];
  const withoutEditor = (who: InsertEditor) => {
    state = {
      ...state,
      editors: (state.editors ?? []).filter((e) => !sameEditor(e, who)),
    };
  };
  const missingBlobs = new Set<string>();
  const peakCalls: string[] = [];
  /** The meters' parts: every part at 0 (the fake makes no sound). */
  const partMeters = () =>
    Object.fromEntries(
      Object.entries(parts).map(([project, list]) => [
        project,
        Object.fromEntries(Object.keys(list).map((id) => [id, 0])),
      ]),
    );
  let audio: AudioSettings = { ...DEFAULT_AUDIO_SETTINGS };
  /** The hello of the output `audio` asks for (missing → the default). */
  const helloFor = (a: AudioSettings): EngineHello => {
    const chosen = FAKE_DEVICES.outputs.find((d) => d.id === a.output);
    const out = chosen ?? FAKE_DEVICES.outputs[0];
    const rate =
      a.sampleRate !== null && out.sampleRates.includes(a.sampleRate)
        ? a.sampleRate
        : (out.defaultSampleRate ?? 48000);
    return {
      ...FAKE_HELLO,
      device: out.name,
      outputId: out.id,
      format: out.formats[0] ?? 'f32',
      sampleRate: rate,
      bufferFrames: a.bufferFrames,
      requestedBufferFrames: a.bufferFrames,
      fallback: a.output !== null && !chosen,
    };
  };
  return {
    parts,
    clips,
    midi,
    channels,
    inserts,
    missingPlugins,
    failingPlugins,
    editors,
    stateCalls,
    closeEditor: withoutEditor,
    missingBlobs,
    peakCalls,
    calls,
    set: (o) => {
      state = { ...state, ...o };
    },
    start: async () => {
      if (state.state !== 'down') state = running();
      return state;
    },
    restart: async () => {
      state = running();
      return state;
    },
    status: async () => state,
    devices: async () => {
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      return FAKE_DEVICES;
    },
    audioSettings: async () => audio,
    setAudio: async (settings) => {
      audio = {
        ...settings,
        trackInputs: audio.trackInputs,
        trackMidi: audio.trackMidi,
        send: audio.send,
      };
      if (state.state === 'running')
        state = { ...state, hello: helloFor(audio) };
      return state;
    },
    recordStart: async () => {
      throw new Error('the fake engine does not record (fakeAudioEngine does)');
    },
    setTrackInput: async (song, track, channel, stereo = false) => {
      const kept = (audio.trackInputs ?? []).filter(
        (x) => x.song !== song || x.track !== track,
      );
      audio = {
        ...audio,
        trackInputs:
          channel !== null && (channel > 1 || stereo)
            ? [...kept, { song, track, channel, ...(stereo ? { stereo } : {}) }]
            : kept,
      };
      return audio;
    },
    recordedMidi: async () => null,
    setTrackMidi: async (song, track, device, live) => {
      audio = withTrackMidi(audio, song, track, device, live);
      return audio;
    },
    setSend: async (send) => {
      audio = { ...audio, send };
      return { bridge: null };
    },
    sendBridge: async () => ({ path: null }),
    pickBridge: async () => ({ path: null }),
    recordStop: async () => ({ cancelled: true }),
    measureLatency: async () => ({ failed: 'noInput' }),
    monitorInput: async () => {
      throw new Error('the fake engine has no input (fakeAudioEngine does)');
    },
    peaks: async (blob) => {
      peakCalls.push(blob);
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      if (missingBlobs.has(blob)) return { waiting: true };
      return fakeBlobPeaks(blob);
    },
    level: async (blob) => {
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      return missingBlobs.has(blob) ? { waiting: true } : { peak: -7.3 };
    },
    mergeMidi: async (over, _add, at) => ({
      blob: `${'e'.repeat(64)}.mid`,
      len: Math.max(over.len, at + 960),
      added: 38,
    }),
    midiNotes: async (blob) =>
      missingBlobs.has(blob) ? { waiting: true } : { notes: fakeNotes() },
    midiEdit: createFakeMidiEdit(async (blob) =>
      missingBlobs.has(blob) ? { waiting: true } : { notes: fakeNotes() },
    ),
    insertState: async (who) => {
      stateCalls.push(who);
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      return { state: fakeStateName(stateCalls.length), bytes: 10 };
    },
    call: async (method, params) => {
      calls.push({ method, params });
      if (state.state !== 'running')
        throw new Error('the engine is not running');
      const project = String(params?.project ?? '');
      if (method === 'part.set') {
        const id = String(params?.id);
        const was = parts[project]?.[id];
        parts[project] = {
          ...parts[project],
          [id]: {
            instrument: String(params?.instrument),
            notes: (params?.notes as unknown[]) ?? [],
            mute:
              typeof params?.mute === 'boolean'
                ? params.mute
                : (was?.mute ?? false),
            gain:
              typeof params?.gain === 'number' ? params.gain : (was?.gain ?? 1),
          },
        };
      }
      if (method === 'part.remove') delete parts[project]?.[String(params?.id)];
      if (method === 'clip.set') {
        if (missingBlobs.has(String(params?.blob))) return { waiting: true };
        clips[project] = {
          ...clips[project],
          [String(params?.id)]: { ...params },
        };
        return { slot: 0 };
      }
      if (method === 'clip.remove') {
        const removed = Boolean(clips[project]?.[String(params?.id)]);
        delete clips[project]?.[String(params?.id)];
        return { removed };
      }
      if (method === 'midi.set') {
        const id = String(params?.track);
        const late = ((params?.clips ?? []) as { id: string; blob: string }[])
          .filter((c) => missingBlobs.has(c.blob))
          .map((c) => c.id);
        midi[project] = {
          ...midi[project],
          [id]: { ...midi[project]?.[id], ...params },
        };
        return { waiting: late, failed: [] };
      }
      if (method === 'midi.remove')
        delete midi[project]?.[String(params?.track)];
      if (method === 'channel.set' || method === 'channel.remove') {
        const key = `${String(params?.kind)}:${String(params?.id)}`;
        const was = channels[project]?.[key];
        if (method === 'channel.remove') {
          delete channels[project]?.[key];
          return { removed: Boolean(was) };
        }
        channels[project] = {
          ...channels[project],
          [key]: { ...was, ...params },
        };
        return { slot: null };
      }
      if (method === 'insert.set') {
        const kind = String(params?.kind);
        const key =
          kind === 'master' ? 'master' : `${kind}:${String(params?.id)}`;
        const list = (params?.inserts ?? []) as {
          id: string;
          plugin: string;
          bypass?: boolean;
          state?: string;
        }[];
        inserts[project] = { ...inserts[project], [key]: list };
        if (list.length === 0) delete inserts[project][key];
        return {
          inserts: list.map((i) =>
            missingPlugins.has(i.plugin)
              ? { id: i.id, state: 'missing' }
              : i.state !== undefined && missingBlobs.has(i.state)
                ? { id: i.id, state: 'waiting' }
                : failingPlugins.has(i.plugin)
                  ? { id: i.id, state: 'failed', error: 'it does not load' }
                  : { id: i.id, state: i.bypass ? 'bypassed' : 'running' },
          ),
        };
      }
      if (method === 'insert.editor') {
        editors.push({ ...params });
        const who = editorOf(params);
        withoutEditor(who);
        if (params?.open)
          state = { ...state, editors: [...(state.editors ?? []), who] };
        return { open: Boolean(params?.open) };
      }
      if (method === 'project.remove') {
        delete clips[String(params?.id)];
        delete midi[String(params?.id)];
        delete channels[String(params?.id)];
        delete inserts[String(params?.id)];
      }
      if (method === 'part.mix') {
        const missing: string[] = [];
        for (const [id, mix] of Object.entries(
          (params?.parts ?? {}) as Record<
            string,
            { mute?: boolean; gain?: number }
          >,
        )) {
          const part = parts[project]?.[id];
          if (!part) missing.push(id);
          else Object.assign(part, mix);
        }
        return { missing };
      }
      if (method.startsWith('part.') && state.meters) {
        state = { ...state, meters: { ...state.meters, parts: partMeters() } };
      }
      if (method === 'debug.crash') {
        state = {
          ...state,
          state: 'restarting',
          meters: null,
          crashes: state.crashes + 1,
          lastExit: '終了しました（コード 0xC0000409）',
        };
      }
      if (method === 'transport.click' || method === 'transport.loop') {
        const meters = state.meters ?? fakeMeters();
        const loop =
          params?.on === true
            ? {
                startBar: Number(params.startBar),
                endBar: Number(params.endBar),
              }
            : null;
        state = {
          ...state,
          meters:
            method === 'transport.click'
              ? { ...meters, click: params?.on === true }
              : { ...meters, loop },
        };
      }
      if (method === 'transport.play' || method === 'transport.stop') {
        const meters = state.meters ?? fakeMeters();
        state = {
          ...state,
          meters: { ...meters, playing: method === 'transport.play' },
        };
      }
      return {};
    },
  };
}
