/** The `engine_*` commands in memory, for tests and stories. */
import type {
  EngineCommands,
  EngineHello,
  EngineMeters,
  EngineMethod,
  EngineStatus,
} from './engine';

export const FAKE_HELLO: EngineHello = {
  name: 'ice-engine',
  version: '0.1.0',
  protocol: 1,
  host: 'Wasapi',
  device: 'スピーカー (Realtek(R) Audio)',
  sampleRate: 48000,
  channels: 2,
  bufferFrames: null,
  error: null,
  maxProjects: 8,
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
    outputLost: false,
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
