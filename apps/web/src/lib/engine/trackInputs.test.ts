import { describe, expect, it } from 'vitest';
import { DEFAULT_AUDIO_SETTINGS } from './engine';
import {
  channelsLabel,
  channelsOf,
  inputChoices,
  missingChannels,
  sharedInput,
  trackInputFor,
} from './trackInputs';

const mono = (channel: number) => ({ channel, stereo: false });
const pair = (channel: number) => ({ channel, stereo: true });

describe('what a track records (#303)', () => {
  it('is the choice kept for the song and track, else channel 1', () => {
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      trackInputs: [
        { song: 's1', track: 'a1', channel: 2 },
        { song: 's2', track: 'a1', channel: 3, stereo: true },
      ],
    };
    expect(trackInputFor(settings, 's1', 'a1')).toEqual(mono(2));
    expect(trackInputFor(settings, 's2', 'a1')).toEqual(pair(3));
    expect(trackInputFor(settings, 's1', 'a2')).toEqual(mono(1));
    expect(trackInputFor(DEFAULT_AUDIO_SETTINGS, 's1', 'a1')).toEqual(mono(1));
    expect(channelsOf(pair(3))).toEqual([3, 4]);
    expect(channelsLabel(pair(3))).toBe('3–4');
    expect(channelsLabel(mono(5))).toBe('5');
  });

  it('offers each channel, the pairs that fit, and the one kept', () => {
    const labels = (n: number, kept = mono(1)) =>
      inputChoices(n, kept).map(channelsLabel);
    expect(labels(5)).toEqual(['1', '2', '3', '4', '5', '1–2', '3–4']);
    expect(labels(1)).toEqual(['1']);
    expect(labels(0)).toEqual(['1']);
    expect(labels(2, pair(1))).toEqual(['1', '2', '1–2']);
    expect(labels(2, pair(5))).toEqual(['1', '2', '1–2', '5–6']);
  });

  it('finds the tracks that share a channel, stereo pairs included', () => {
    const takes = [[1], [3], [5, 6], [3, 4], [4]].map((channels, i) => ({
      id: i,
      channels,
    }));
    expect(sharedInput(takes).map((t) => t.id)).toEqual([1, 3]);
    expect(sharedInput(takes.slice(0, 3))).toEqual([]);
  });

  it('reads the channels the engine says are missing', () => {
    expect(
      missingChannels('input noChannel: the input has no channel 5, 6'),
    ).toEqual([5, 6]);
    expect(missingChannels(new Error('input noChannel: 5'))).toEqual([5]);
    expect(missingChannels('input inUse: 5')).toEqual([]);
  });
});
