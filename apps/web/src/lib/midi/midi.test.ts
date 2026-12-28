import { describe, expect, it, vi } from 'vitest';
import {
  desktopMidi,
  isMidiAction,
  isSessionAction,
  isSetAction,
  isViewerAction,
  MIDI_ACTIONS,
  triggerLabel,
} from './midi';

describe('triggerLabel', () => {
  it('names controllers, programs and notes (C3 = 60)', () => {
    expect(triggerLabel({ kind: 'cc', number: 64, channel: 1 })).toBe(
      'CC 64 · ch1',
    );
    expect(triggerLabel({ kind: 'program', number: 5, channel: 16 })).toBe(
      'プログラム 5 · ch16',
    );
    expect(triggerLabel({ kind: 'note', number: 60, channel: 10 })).toBe(
      'ノート C3（60） · ch10',
    );
    expect(triggerLabel({ kind: 'note', number: 0, channel: 1 })).toBe(
      'ノート C-2（0） · ch1',
    );
    expect(triggerLabel({ kind: 'note', number: 61, channel: 1 })).toBe(
      'ノート C#3（61） · ch1',
    );
  });
});

describe('actions', () => {
  it('knows the actions the core knows, grouped by where they work', () => {
    expect(MIDI_ACTIONS.map((a) => a.id)).toEqual([
      'session.mute.drums',
      'session.mute.bass',
      'session.mute.chords',
      'session.mute.lead',
      'session.click',
      'session.scene.withoutMine',
      'session.scene.rhythm',
      'session.scene.lead',
      'session.scene.all',
      'session.talk',
      'session.nextSection',
      'session.prevSection',
      'session.nextSong',
      'session.prevSong',
      'viewer.next',
      'viewer.prev',
      'viewer.togglePlay',
    ]);
    expect(
      MIDI_ACTIONS.filter((a) => a.group === 'all').map((a) => a.id),
    ).toEqual(['viewer.next', 'viewer.prev', 'viewer.togglePlay']);
    expect(isMidiAction('viewer.next')).toBe(true);
    expect(isMidiAction('mixer.mute')).toBe(false);
    expect(isViewerAction('viewer.prev')).toBe(true);
    expect(isViewerAction('session.click')).toBe(false);
    expect(isSessionAction('session.click')).toBe(true);
    expect(isSessionAction('session.unknown')).toBe(false);
    expect(isMidiAction('session.talk')).toBe(true);
    expect(isSessionAction('session.talk')).toBe(false);
    expect(isSessionAction('session.nextSong')).toBe(true);
    expect(isSetAction('session.nextSong')).toBe(true);
    expect(isSetAction('session.nextSection')).toBe(false);
  });
});

describe('desktopMidi', () => {
  it('calls the midi_* commands with their arguments', async () => {
    const invoke = vi.fn(async () => null);
    const midi = desktopMidi(invoke);
    await midi.devices();
    await midi.mappings();
    await midi.learn('viewer.prev');
    await midi.cancelLearn();
    await midi.clear('viewer.next');
    await midi.nextAction();
    expect(invoke.mock.calls).toEqual([
      ['midi_devices', undefined],
      ['midi_mappings', undefined],
      ['midi_learn', { action: 'viewer.prev' }],
      ['midi_learn_cancel', undefined],
      ['midi_clear', { action: 'viewer.next' }],
      ['midi_next_action', undefined],
    ]);
  });
});
