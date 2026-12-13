import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useMidiActions } from '../../hooks/useMidiActions';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import type { MidiAction } from '../../lib/midi/midi';
import { MidiProvider } from './MidiProvider';

const pedal = { kind: 'cc', number: 64, channel: 1 } as const;
const back = { kind: 'cc', number: 65, channel: 1 } as const;

function Listener({ onAction }: { onAction: (a: MidiAction) => void }) {
  useMidiActions(onAction);
  return null;
}

function setup() {
  return createFakeMidi({
    mappings: [
      { action: 'viewer.next', trigger: pedal },
      { action: 'viewer.prev', trigger: back, device: 'FS-6' },
    ],
  });
}

describe('MidiProvider', () => {
  it('hands a mapped press to the listening screen', async () => {
    const midi = setup();
    const onAction = vi.fn();
    render(
      <MidiProvider commands={midi}>
        <Listener onAction={onAction} />
      </MidiProvider>,
    );
    midi.press(pedal, 'any port');
    await waitFor(() => expect(onAction).toHaveBeenCalledWith('viewer.next'));
    midi.press(back, 'another port'); // learned on FS-6 only
    midi.press(back, 'FS-6');
    await waitFor(() => expect(onAction).toHaveBeenCalledWith('viewer.prev'));
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it('gives a press only to the newest listener, and to the next one after it leaves', async () => {
    const midi = setup();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <MidiProvider commands={midi}>
        <Listener onAction={first} />
        <Listener onAction={second} />
      </MidiProvider>,
    );
    midi.press(pedal, 'p');
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();

    // The next song's viewer: the old one unmounts, the new one hears.
    const third = vi.fn();
    rerender(
      <MidiProvider commands={midi}>
        <Listener onAction={third} />
      </MidiProvider>,
    );
    midi.press(pedal, 'p');
    await waitFor(() => expect(third).toHaveBeenCalledTimes(1));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does nothing without commands', () => {
    const onAction = vi.fn();
    render(
      <MidiProvider commands={null}>
        <Listener onAction={onAction} />
      </MidiProvider>,
    );
    expect(onAction).not.toHaveBeenCalled();
  });
});
