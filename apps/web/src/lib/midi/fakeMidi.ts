/**
 * The `midi_*` commands in memory, for unit tests and stories: `press` plays
 * a control as the Rust side would see it (a waiting learn takes it, else
 * its mapped action goes to `nextAction`).
 */
import type { WantedMidi } from '../engine/takes';
import { TALK_ACTION } from './midi';
import type {
  MidiAction,
  MidiCommands,
  MidiDevices,
  MidiMapping,
  MidiMappings,
  MidiPhase,
  MidiPress,
  MidiTrigger,
} from './midi';

export interface FakeMidi extends MidiCommands {
  /** A control was pressed on `device`. */
  press(trigger: MidiTrigger, device: string): void;
  /** … and let go of. */
  release(trigger: MidiTrigger, device: string): void;
  /** The tracks of each `monitor` call. */
  monitored: (readonly WantedMidi[])[];
  /** Whether a learn is waiting. */
  learning(): boolean;
  /** Ports found by the next `devices()` / `inputs()` call. */
  setInputs(inputs: string[], error?: string): void;
}

export function createFakeMidi(
  o: { inputs?: string[]; mappings?: MidiMapping[]; error?: string } = {},
): FakeMidi {
  let devices: MidiDevices = { inputs: o.inputs ?? [], error: o.error };
  let mappings: MidiMappings = {
    version: 1,
    mappings: [...(o.mappings ?? [])],
  };
  let learn: {
    action: MidiAction;
    done: (m: MidiMapping | null) => void;
  } | null = null;
  const queue: MidiPress[] = [];
  let waiter: ((a: MidiPress | null) => void) | null = null;
  const same = (a: MidiTrigger, b: MidiTrigger) =>
    a.kind === b.kind && a.number === b.number && a.channel === b.channel;
  const copy = (): MidiMappings => ({
    version: 1,
    mappings: mappings.mappings.map((m) => ({ ...m })),
  });

  const run = (trigger: MidiTrigger, device: string, phase: MidiPhase) => {
    const hit = mappings.mappings.find(
      (m) =>
        same(m.trigger, trigger) &&
        (m.device === undefined || m.device === device),
    );
    if (!hit || (phase === 'up' && hit.action !== TALK_ACTION)) return;
    const press = { action: hit.action, phase };
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(press);
    } else queue.push(press);
  };

  const monitored: FakeMidi['monitored'] = [];
  return {
    monitored,
    monitor: async (tracks) => {
      monitored.push(tracks);
    },
    devices: async () => ({ ...devices, inputs: [...devices.inputs] }),
    inputs: async () => ({ ...devices, inputs: [...devices.inputs] }),
    mappings: async () => copy(),
    learn: (action) =>
      new Promise((resolve) => {
        learn?.done(null);
        learn = { action, done: resolve };
      }),
    cancelLearn: async () => {
      const l = learn;
      learn = null;
      l?.done(null);
    },
    clear: async (action) => {
      mappings = {
        version: 1,
        mappings: mappings.mappings.filter((m) => m.action !== action),
      };
      return copy();
    },
    nextAction: () =>
      new Promise((resolve) => {
        const next = queue.shift();
        if (next !== undefined) resolve(next);
        else waiter = resolve;
      }),
    press(trigger, device) {
      if (learn) {
        const { action, done } = learn;
        learn = null;
        const mapping: MidiMapping = { action, trigger, device };
        mappings = {
          version: 1,
          mappings: [
            ...mappings.mappings.filter(
              (m) =>
                m.action !== action &&
                !(same(m.trigger, trigger) && m.device === device),
            ),
            mapping,
          ],
        };
        done({ ...mapping });
        return;
      }
      run(trigger, device, trigger.kind === 'program' ? 'toggle' : 'down');
    },
    release: (trigger, device) => run(trigger, device, 'up'),
    learning: () => learn !== null,
    setInputs(inputs, error) {
      devices = { inputs, error };
    },
  };
}
