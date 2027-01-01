/**
 * The audio engine (D4 spike #226, D5 #231) as the desktop app's audio page
 * sees it: `engine_*` commands (apps/desktop/src/engine.rs) over the
 * separate `ice-engine` process. Only commands and meter values travel; the
 * sound stays in the engine.
 */
import { desktopMidiEdit, type MidiEditCommands } from './midiEdit';
import type { DesktopInvoke } from '../sync/desktopSync';
import {
  isCancelled,
  type RecordStarted,
  type RecordStopped,
  type MergedMidi,
  type MidiRange,
  type WantedMidi,
  type WantedTake,
} from './takes';

export type EngineState =
  'stopped' | 'starting' | 'running' | 'restarting' | 'down';

/** The engine's `engine.hello`: its output. */
export interface EngineHello {
  name: string;
  version: string;
  protocol: number;
  host: string;
  device: string;
  sampleRate: number;
  channels: number;
  bufferFrames: number | null;
  /** The output's id (`AudioDevice.id`); null without an output. */
  outputId: string | null;
  /** The output's sample format (`f32`, `i16`, …). */
  format: string | null;
  /** The buffer asked for (`AudioSettings.bufferFrames`), if any. */
  requestedBufferFrames: number | null;
  /** The chosen output was not found: the default output is open instead. */
  fallback: boolean;
  /** Why it has no output (it still runs and answers). */
  error: string | null;
  maxProjects: number;
}

/** One output or input of `engine.devices`. Names can repeat: use `id`. */
export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
  /**
   * Rates it can open. With WASAPI shared mode this is only the Windows
   * mixer's rate for that device.
   */
  sampleRates: number[];
  defaultSampleRate: number | null;
  channels: number | null;
  formats: string[];
  /**
   * An input: what it gives when opened alone (#257, protocol 21); null = it
   * cannot be. None for outputs and from older engines.
   */
  exclusive?: { channels: number; sampleRate: number } | null;
}

/**
 * How the input is opened (#257): with other apps through Windows' mixer, or
 * alone with every channel it has. The output is always shared.
 */
export type InputMode = 'shared' | 'exclusive';

export interface EngineDevices {
  outputs: AudioDevice[];
  inputs: AudioDevice[];
}

/**
 * This installation's audio choices (`audio.json`), null = the default.
 * WASAPI shared mode calls back about every 10 ms whatever buffer is asked.
 */
export interface AudioSettings {
  output: string | null;
  input: string | null;
  sampleRate: number | null;
  bufferFrames: number | null;
  /** None = shared (older apps). */
  inputMode?: InputMode;
  /**
   * The loopback's offsets, one per output / input / buffer / mode as chosen
   * (D6-2): only `measureLatency` changes them (`setAudio` keeps them).
   */
  latencyOffsets?: LatencyOffset[];
  /**
   * The input channel each song's track records (D6-3c), channel 1 left
   * out: only `setTrackInput` changes them (`setAudio` keeps them).
   */
  trackInputs?: TrackInput[];
  /**
   * The MIDI port each song's MIDI track listens to (D11), the one chosen
   * last at the end: only `setTrackMidi` changes them (`setAudio` keeps them).
   */
  trackMidi?: TrackMidi[];
  /**
   * What this PC sends to SYNCROOM (D8-3): only `setSend` changes it
   * (`setAudio` keeps it). None from older apps.
   */
  send?: SendSettings;
}

/** An instrument played live: a channel of the input (from 1). */
export interface SendInput {
  channel: number;
  /** dB, −60 (silence) … 12. */
  gain: number;
  /** −1 … 1. */
  pan: number;
  mute: boolean;
}

/** What this PC sends to SYNCROOM (docs/syncroom-design.md). */
export interface SendSettings {
  /** 「送る量」 (dB). */
  gain: number;
  /** The song is sent too. */
  backing: boolean;
  /** At most `MAX_SEND_INPUTS`. */
  inputs: SendInput[];
  /** The microphone 「押して話す」 opens. */
  talk: { channel: number; gain: number } | null;
}

export const MAX_SEND_INPUTS = 2;

/** As the desktop's: the first channel as an instrument. */
export const DEFAULT_SEND: SendSettings = {
  gain: 0,
  backing: false,
  inputs: [{ channel: 1, gain: 0, pan: 0, mute: false }],
  talk: null,
};

/** The sample rates SYNCROOM (and so the bridge) works at. */
export const SEND_RATES: readonly number[] = [44100, 48000];

/** The input channel (from 1) a song's audio track records. */
export interface TrackInput {
  song: string;
  track: string;
  channel: number;
  /** With the next channel, as one stereo take (#303). */
  stereo?: boolean;
}

/** The MIDI port (by name) a song's MIDI track listens to (D11). */
export interface TrackMidi {
  song: string;
  track: string;
  device: string;
  /** It sounds in ICE while played (its R on); absent = no. */
  live?: boolean;
}

/** What is played while a recording runs (`engine_recorded_midi`). */
export interface RecordedNow {
  /** µs, on the notes' clock. */
  now: number;
  /** What to ask from the next time. */
  next: number;
  /** `device` = the notes' first value. */
  tracks: { track: string; device: number }[];
  /** `[device, µs, key, velocity]`; velocity 0 lets the key go. */
  notes: [number, number, number, number][];
}

/** How much later a sound comes in than the engine's clocks say (ms). */
export interface LatencyOffset {
  output: string | null;
  input: string | null;
  bufferFrames: number | null;
  /** None = shared (older apps). */
  inputMode?: InputMode;
  ms: number;
}

/** Why a loopback measurement did not count. */
export type LatencyFault = 'tooFew' | 'unstable' | 'outOfRange' | 'noInput';

/** `engine_measure_latency` (D6-2, docs/recording-design.md §5.2). */
export type LatencyMeasured =
  | {
      offsetMs: number;
      spreadMs: number;
      found: number;
      clicks: number;
      input: string;
      inputId: string | null;
    }
  | { failed: LatencyFault };

/** The offset measured for the setup `settings` chooses, if any. */
export function latencyOffsetFor(settings: AudioSettings): number | null {
  const found = settings.latencyOffsets?.find(
    (o) =>
      o.output === settings.output &&
      o.input === settings.input &&
      o.bufferFrames === settings.bufferFrames &&
      (o.inputMode ?? 'shared') === (settings.inputMode ?? 'shared'),
  );
  return found ? found.ms : null;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  output: null,
  input: null,
  sampleRate: null,
  bufferFrames: null,
};

/** How the sending to SYNCROOM is doing (`EngineMeters.send`). */
export interface SendMeters {
  /**
   * `checking` = loaded, nothing sounded yet that would tell whether
   * SYNCROOM listens; `through` = it does not; `stopped` = it gave NaN.
   */
  bridge: 'loading' | 'checking' | 'running' | 'through' | 'stopped' | 'failed';
  error?: string | null;
  /** Push to talk is open. */
  talk?: boolean;
  /** What is sent, after the limiter (0 … 1). */
  peak: number;
  /** What the limiter takes off (dB, ≥ 0). */
  reduction?: number;
}

/** `engine.meters`: peaks (0 … 1) since the last one, and the transport. */
export interface EngineMeters {
  playing: boolean;
  /** Beats left of a count before playing (#240, protocol 19); null = none. */
  countIn?: number | null;
  seconds: number;
  callbacks: number;
  /** Frames of the last audio callback (the real buffer size). */
  bufferFrames: number;
  underruns: number;
  /** Glitches (late callbacks and underruns) in the last 10 minutes. */
  underruns10m: number;
  outputLost: boolean;
  /** The metronome click (`transport.click`). */
  click: boolean;
  /** The loop (`transport.loop`), 1-based bars, end exclusive. */
  loop: { startBar: number; endBar: number } | null;
  master: [number, number];
  projects: Record<string, [number, number]>;
  /**
   * What each project is (#240, protocol 20): the song the transport is
   * about, one that waits (`next` once it is reserved), and the last one
   * while it rings on and after.
   */
  songs?: Record<string, 'current' | 'waiting' | 'next' | 'ringing' | 'ended'>;
  /** Each project's parts' peaks (0 … 1) by part id (D5-2). */
  parts: Record<string, Record<string, number>>;
  /**
   * Each project's channels' peaks (0 … 1, left and right) by kind and id
   * (D7-1, protocol 7).
   */
  channels?: Record<
    string,
    Partial<
      Record<'part' | 'track' | 'return', Record<string, [number, number]>>
    >
  >;
  /** The last callback's render time ÷ its length (D7-1). */
  cpu?: number;
  /**
   * How late the song sounds, in frames at the output's rate: the latest
   * path through the plugins, which every other one waits for (D7-3c,
   * protocol 12).
   */
  latency?: number;
  /**
   * The song on the master (every project after the master gain, not the
   * click): its short-term loudness (LUFS, the last 3 s) and its true peak
   * since the last meters (dBTP), 0.1 dB, null for silence (D7-4,
   * protocol 13).
   */
  loudness?: { shortTerm: number | null; truePeak: number | null };
  /**
   * Each project's inserts that failed to load or were stopped (NaN), by
   * chain (`track:a1`, `master`, …) and insert id (D7-3, protocol 8).
   */
  inserts?: Record<
    string,
    Record<string, Record<string, 'failed' | 'stopped'>>
  >;
  /**
   * Each project's inserts whose plugin state changed since it was last
   * saved or loaded, by chain and insert id (D7-3b, protocol 11).
   */
  unsaved?: Record<string, Record<string, string[]>>;
  /** The input's level while it is open (a take, D6-2). */
  input?: {
    peak: number;
    clipped: boolean;
    /** Each of its first 16 channels' peaks (D8-4; 16 since #257). */
    channels?: number[];
    /** It went away or could not be opened; tried again every second. */
    lost?: boolean;
  } | null;
  /**
   * The sending to SYNCROOM (D8-1 … D8-4, protocol 17); null while it is off.
   */
  send?: SendMeters | null;
  /** A take being recorded (D6-2): counting in, or started (playing). */
  recording?: {
    tick: number;
    countingIn: boolean;
    started: boolean;
    dropped: number;
    /** The take reached its limit (60 min): the transport stopped. */
    limited?: boolean;
    /** A file could not be written on: the transport stopped (#303). */
    failed?: boolean;
    /** Over the loop: the pass that is on, from 1 (D11). */
    pass?: number | null;
  } | null;
}

/** A part's place in the mix (`part.mix`; a scene is several at once). */
export interface PartMix {
  mute?: boolean;
  /** 0 … 2. */
  gain?: number;
}

export interface EngineStatus {
  state: EngineState;
  hello: EngineHello | null;
  meters: EngineMeters | null;
  lastExit: string | null;
  crashes: number;
  restartMs: number | null;
  /** The inserts whose plugin window is open (D7-3b; none from older apps). */
  editors?: InsertEditor[];
  /**
   * The insert the last crash (or stuck audio thread) came from, as the
   * crumbs said, with what it was doing; none when no plugin was named.
   * Until 「エンジンを再起動」.
   */
  crashedIn?: (InsertEditor & { doing: string }) | null;
  /** Inserts stopped for taking the engine down twice in a minute. */
  stopped?: InsertEditor[];
  /** The engine died while given everything back: it runs without plugins. */
  withoutPlugins?: boolean;
  /**
   * Whether this PC sends to SYNCROOM (D8-3): turned on, but the bridge is
   * not found (`missing`) or was stopped (`crashed`).
   */
  send?: 'off' | 'on' | 'missing' | 'crashed';
}

/** An insert whose plugin window is open: its channel and id. */
export interface InsertEditor {
  project: string;
  kind: 'part' | 'track' | 'return' | 'master';
  /** None for the master. */
  id?: string;
  insert: string;
}

/** What the page may ask (the desktop allows only these). */
export type EngineMethod =
  | 'engine.ping'
  | 'engine.status'
  | 'transport.play'
  | 'transport.stop'
  | 'transport.seek'
  | 'transport.tempo'
  | 'transport.loop'
  | 'transport.click'
  | 'transport.next'
  | 'test.tone'
  | 'project.set'
  | 'project.remove'
  | 'master.gain'
  | 'part.set'
  | 'part.remove'
  | 'part.mix'
  | 'clip.set'
  | 'clip.remove'
  | 'midi.set'
  | 'midi.remove'
  | 'channel.set'
  | 'channel.remove'
  | 'insert.set'
  | 'insert.editor'
  | 'loudness.measure'
  | 'send.talk'
  | 'debug.crash';

export interface EngineCommands {
  start(): Promise<EngineStatus>;
  restart(): Promise<EngineStatus>;
  status(): Promise<EngineStatus>;
  /** The outputs and inputs (fails while the engine is not running). */
  devices(): Promise<EngineDevices>;
  audioSettings(): Promise<AudioSettings>;
  /** Saves the choices and reopens the output of a running engine. */
  setAudio(settings: AudioSettings): Promise<EngineStatus>;
  call(
    method: EngineMethod,
    params?: Record<string, unknown>,
  ): Promise<unknown>;
  /**
   * Records `takes` from where the transport stands (stopped): one bar of
   * count-in once the input flows, then it plays (D6-2). Each take = one or
   * two input channels (from 1; #303). One mono take of a channel the input
   * lacks records the first, with `channelFallback`; otherwise that fails
   * (`inputFault`). Fails without a sync folder. `midi` (D11) = the MIDI
   * tracks recorded too; without `takes` no input is opened. A port that is
   * not there fails (`awayInstrument`).
   */
  recordStart(
    takes: WantedTake[],
    midi?: WantedMidi[],
    loop?: { overdub: boolean } | null,
  ): Promise<RecordStarted>;
  /**
   * Keeps the input channel `song`'s `track` records (null / 1 = the
   * first; `stereo`: with the next one) in this installation's audio
   * settings; answers them as saved.
   * Works while the engine is not running.
   */
  setTrackInput(
    song: string,
    track: string,
    channel: number | null,
    stereo?: boolean,
  ): Promise<AudioSettings>;
  /**
   * Keeps the MIDI port `song`'s MIDI `track` listens to (null = none), and
   * whether it sounds while played (left out = as it was), like
   * `setTrackInput`.
   */
  setTrackMidi(
    song: string,
    track: string,
    device: string | null,
    live?: boolean,
  ): Promise<AudioSettings>;
  /**
   * What is played on the recorded MIDI tracks, from the `after`th message
   * on; null when no recording with MIDI runs.
   */
  recordedMidi(after: number): Promise<RecordedNow | null>;
  /**
   * Keeps what this PC sends to SYNCROOM, and turns it on or off (`on` left
   * out = as it is). Works while the engine is not running.
   */
  setSend(settings: SendSettings, on?: boolean): Promise<unknown>;
  /** The SYNCROOM bridge this PC would use (null = not found). */
  sendBridge(): Promise<{ path: string | null }>;
  /**
   * The OS folder picker for the bridge; fails when what was chosen is not
   * the bridge. Cancelled = no change.
   */
  pickBridge(): Promise<{ path: string | null }>;
  /** Stops the takes and stores each as a blob in the sync folder. */
  recordStop(): Promise<RecordStopped>;
  /**
   * The loopback measurement (stopped): clicks out, found in the input; a
   * result that counts is kept for the setup chosen now.
   */
  measureLatency(): Promise<LatencyMeasured>;
  /** Opens (or closes) the input for its level (the meters' `input`). */
  monitorInput(on: boolean): Promise<unknown>;
  /**
   * A blob's waveform (D6-3, docs/arrange-design.md §2): the engine reads
   * the whole file the first time. `{waiting: true}` while the file has not
   * come; fails while the engine is not running.
   */
  peaks(blob: string): Promise<BlobPeaks>;
  /**
   * The loudest sample of `len` frames of a blob from `start` on, in dBFS
   * (D14, for 「ノーマライズ」); null = silence. Works like `peaks`.
   */
  level(blob: string, start: number, len: number): Promise<BlobLevel>;
  /**
   * The notes in a MIDI clip's file (D11). Works while the engine is not
   * running.
   */
  midiNotes(blob: string): Promise<BlobNotes>;
  /** The MIDI clips open for editing (D11); works like `midiNotes`. */
  midiEdit: MidiEditCommands;
  /** A new file: `over` with the clip `add` played over it from tick `at`. */
  mergeMidi(over: MidiRange, add: string, at: number): Promise<MergedMidi>;
  /**
   * A running insert's state (its plugin's own bytes) stored as a
   * `<sha256>.state` blob in the sync folder (D7-3b): the name its line
   * then names. Fails without a sync folder or a running insert.
   */
  insertState(insert: InsertEditor): Promise<{ state: string; bytes: number }>;
}

/** `engine_peaks`' answer (the engine's `clip.peaks`). */
export type BlobPeaks =
  | {
      /** The file's sample rate and frames. */
      rate: number;
      frames: number;
      /** Frames each peak covers. */
      every: number;
      /** base64: one byte (0…255, the largest swing) per `every` frames. */
      peaks: string;
    }
  | { waiting: true };

/** `engine_clip_level`'s answer (the engine's `clip.level`). */
export type BlobLevel = { peak: number | null } | { waiting: true };

/** A note of a MIDI clip's file: `[at, len, key, velocity]` in its ticks. */
export type BlobNote = readonly [number, number, number, number];

/** `engine_midi_notes`' answer: the notes as played (no kit). */
export type BlobNotes = { notes: BlobNote[] } | { waiting: true };

/** The peak bytes of a `BlobPeaks`. */
export function decodePeaks(base64: string): Uint8Array {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

export function desktopEngine(invoke: DesktopInvoke): EngineCommands {
  return {
    start: () => invoke('engine_start') as Promise<EngineStatus>,
    restart: () => invoke('engine_restart') as Promise<EngineStatus>,
    status: () => invoke('engine_status') as Promise<EngineStatus>,
    devices: () => invoke('engine_devices') as Promise<EngineDevices>,
    audioSettings: () =>
      invoke('engine_audio_settings') as Promise<AudioSettings>,
    setAudio: (settings) =>
      invoke('engine_set_audio', { settings }) as Promise<EngineStatus>,
    call: (method, params) => invoke('engine_call', { method, params }),
    recordStart: (takes, midi = [], loop = null) =>
      invoke('engine_record_start', {
        takes,
        midiTracks: midi,
        midiLoop: loop,
      }) as Promise<RecordStarted>,
    setTrackInput: (song, track, channel, stereo = false) =>
      invoke('engine_set_track_input', {
        song,
        track,
        channel,
        stereo,
      }) as Promise<AudioSettings>,
    setTrackMidi: (song, track, device, live) =>
      invoke('engine_set_track_midi', {
        song,
        track,
        device,
        live: live ?? null,
      }) as Promise<AudioSettings>,
    recordedMidi: (after) =>
      invoke('engine_recorded_midi', { after }) as Promise<RecordedNow | null>,
    setSend: (settings, on) =>
      invoke('engine_set_send', { settings, on: on ?? null }),
    sendBridge: () =>
      invoke('engine_send_bridge') as Promise<{ path: string | null }>,
    pickBridge: () =>
      invoke('engine_pick_bridge') as Promise<{ path: string | null }>,
    recordStop: async () => {
      const done = (await invoke('engine_record_stop')) as RecordStopped;
      // The engine leaves these out when no audio was recorded.
      return isCancelled(done)
        ? done
        : Object.assign({ rate: 0, in: 0, len: 0, dropped: 0 }, done);
    },
    measureLatency: () =>
      invoke('engine_measure_latency') as Promise<LatencyMeasured>,
    monitorInput: (on) => invoke('engine_monitor_input', { on }),
    peaks: (blob) => invoke('engine_peaks', { blob }) as Promise<BlobPeaks>,
    level: (blob, start, len) =>
      invoke('engine_clip_level', { blob, start, len }) as Promise<BlobLevel>,
    mergeMidi: (over, add, at) =>
      invoke('engine_midi_merge', { over, add, at }) as Promise<MergedMidi>,
    midiNotes: (blob) =>
      invoke('engine_midi_notes', { blob }) as Promise<BlobNotes>,
    midiEdit: desktopMidiEdit(invoke),
    insertState: (insert) =>
      invoke('engine_insert_state', { params: insert }) as Promise<{
        state: string;
        bytes: number;
      }>,
  };
}

/** The two projects the page mixes into one master (D8's buses). */
export const SPIKE_PROJECTS = [
  { id: 'spike-a', label: 'プロジェクト A', tone: 'ラ（A4）' },
  { id: 'spike-b', label: 'プロジェクト B', tone: 'ド♯（C♯5）' },
] as const;

/** The meter's floor in dBFS. */
export const METER_FLOOR_DB = -60;

/** A peak (0 … 1) in dBFS, floored at {@link METER_FLOOR_DB}. */
export function peakDb(peak: number): number {
  if (!(peak > 0)) return METER_FLOOR_DB;
  return Math.max(METER_FLOOR_DB, 20 * Math.log10(peak));
}

/** How full a meter is (0 … 100) for a peak, linear in dB. */
export function meterPercent(peak: number): number {
  return Math.min(
    100,
    ((peakDb(peak) - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100,
  );
}

/** 「−12 dB」 / 「−∞」 for a peak. */
export function dbLabel(peak: number): string {
  if (!(peak > 0) || peakDb(peak) <= METER_FLOOR_DB) return '−∞';
  return `${Math.round(peakDb(peak)).toString().replace('-', '−')} dB`;
}

/** 「3 小節 2 拍目 ・ 0:05.2」 from the engine's seconds. */
export function positionLabel(
  seconds: number,
  bpm: number,
  beatsPerBar: number,
): string {
  const beats = Math.floor((seconds * bpm) / 60 + 1e-9);
  const bar = Math.floor(beats / beatsPerBar) + 1;
  const beat = (beats % beatsPerBar) + 1;
  const min = Math.floor(seconds / 60);
  const sec = (seconds - min * 60).toFixed(1).padStart(4, '0');
  return `${bar} 小節 ${beat} 拍目 ・ ${min}:${sec}`;
}

/** A buffer in frames as milliseconds at `sampleRate`, one decimal. */
export function bufferMs(frames: number, sampleRate: number): string {
  if (!(sampleRate > 0)) return '—';
  return `${((frames / sampleRate) * 1000).toFixed(1)} ms`;
}

export const STATE_LABELS: Record<EngineState, string> = {
  stopped: '止まっています',
  starting: '起動しています',
  running: '動作中',
  restarting: '再起動しています',
  down: '止まっています（再起動を待っています）',
};
