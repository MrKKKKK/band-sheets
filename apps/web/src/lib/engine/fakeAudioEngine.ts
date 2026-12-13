/**
 * The D5 engine commands in memory for the audio page and the workspace
 * transport (#231): `fakeEngine.ts` plus saved settings, a moving transport
 * and a failing `setAudio`.
 */
import { FAKE_HELLO, fakeMeters } from './fakeEngine';
import {
  DEFAULT_AUDIO_SETTINGS,
  type AudioSettings,
  type EngineCommands,
  type EngineDevices,
  type EngineMethod,
  type EngineStatus,
} from './engine';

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
  calls: { method: EngineMethod; params?: Record<string, unknown> }[];
  /** Every `setAudio`, in order. */
  saved: AudioSettings[];
  /** Merges into what `status()` answers next. */
  set(over: Partial<EngineStatus>): void;
  /** Moves the playing transport on. */
  advance(seconds: number): void;
  /** Makes the next `setAudio` fail with this message. */
  failNextSet(message: string): void;
}

export function createFakeAudioEngine(
  options: {
    status?: Partial<EngineStatus>;
    settings?: AudioSettings;
    devices?: EngineDevices;
  } = {},
): FakeAudioEngine {
  const devices = options.devices ?? FAKE_DEVICES;
  let settings = options.settings ?? DEFAULT_AUDIO_SETTINGS;
  let failSet: string | null = null;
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
  const setMeters = (over: Partial<NonNullable<EngineStatus['meters']>>) => {
    state = { ...state, meters: { ...meters(), ...over } };
  };
  return {
    calls,
    saved,
    set: (o) => {
      state = { ...state, ...o };
    },
    advance: (seconds) => {
      const m = meters();
      if (m.playing) setMeters({ seconds: m.seconds + seconds });
    },
    failNextSet: (message) => {
      failSet = message;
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
      settings = next;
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
      if (method === 'transport.play') setMeters({ playing: true });
      if (method === 'transport.stop') setMeters({ playing: false });
      if (method === 'transport.seek') {
        setMeters({ seconds: Number(p.seconds ?? 0) });
      }
      if (method === 'transport.click') setMeters({ click: Boolean(p.on) });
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
      return {};
    },
  };
}
