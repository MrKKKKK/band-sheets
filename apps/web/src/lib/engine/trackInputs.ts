/**
 * What an audio track records (#303, docs/multitrack-recording-design.md
 * §4): one of the input's channels, or a fixed stereo pair (1–2, 3–4, …).
 */
import type { AudioSettings } from './engine';

export interface InputChoice {
  /** From 1; the left one when stereo. */
  channel: number;
  /** With the next channel, as one stereo take. */
  stereo: boolean;
}

export const FIRST_INPUT: InputChoice = { channel: 1, stereo: false };

/** What `song`'s `track` records: the choice kept, else channel 1. */
export function trackInputFor(
  settings: AudioSettings,
  song: string,
  track: string,
): InputChoice {
  const kept = settings.trackInputs?.find(
    (t) => t.song === song && t.track === track,
  );
  return kept
    ? { channel: kept.channel, stereo: kept.stereo ?? false }
    : FIRST_INPUT;
}

/** The input's channels a choice records, as `recordStart` takes them. */
export function channelsOf({ channel, stereo }: InputChoice): number[] {
  return stereo ? [channel, channel + 1] : [channel];
}

/** 「5」 or 「3–4」; also a choice's key in the select. */
export function channelsLabel(choice: InputChoice): string {
  return channelsOf(choice).join('–');
}

/**
 * What an input of `channels` channels offers: each one, then the pairs
 * that fit; `kept` last when the input lacks it, so the choice stays.
 */
export function inputChoices(
  channels: number,
  kept: InputChoice,
): InputChoice[] {
  const out: InputChoice[] = [];
  for (let c = 1; c <= Math.max(1, channels); c++)
    out.push({ channel: c, stereo: false });
  for (let c = 1; c + 1 <= channels; c += 2)
    out.push({ channel: c, stereo: true });
  const key = channelsLabel(kept);
  if (!out.some((c) => channelsLabel(c) === key)) out.push(kept);
  return out;
}

/**
 * The first tracks that would record the same channel (mono 3 and stereo
 * 3–4 too): one track and all that share with it; none = [].
 */
export function sharedInput<T extends { channels: readonly number[] }>(
  takes: readonly T[],
): T[] {
  for (const [i, take] of takes.entries()) {
    const same = takes
      .slice(i + 1)
      .filter((other) => other.channels.some((c) => take.channels.includes(c)));
    if (same.length > 0) return [take, ...same];
  }
  return [];
}

/**
 * The channels the engine said the input lacks (「input noChannel: the
 * input has no channel 5, 6」); [] for any other error.
 */
export function missingChannels(error: unknown): number[] {
  const list = /input noChannel: \D*([\d, ]+)/.exec(String(error))?.[1];
  return (list?.match(/\d+/g) ?? []).map(Number);
}
