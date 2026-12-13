/** The `engine_*` commands in memory, for tests and stories. */
import {
  DEFAULT_AUDIO_SETTINGS,
  type AudioSettings,
  type EngineDevices,
  type EngineCommands,
  type EngineHello,
  type EngineMeters,
  type EngineMethod,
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

export interface FakeEngine extends EngineCommands {
  /** Every call, in order. */
  calls: { method: EngineMethod; params?: Record<string, unknown> }[];
  /** Sets what `status()` answers next (merged). */
  set(over: Partial<EngineStatus>): void;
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
      audio = { ...settings };
      if (state.state === 'running')
        state = { ...state, hello: helloFor(audio) };
      return state;
    },
    call: async (method, params) => {
      calls.push({ method, params });
      if (state.state !== 'running')
        throw new Error('the engine is not running');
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
