/**
 * The song's mix as the engine takes it (D7-1, docs/mix-design.md §6, §7):
 * each `{x_mix:}` line of the text (`lib/timeline.ts`) becomes a
 * `channel.set` of its channel, every return track a return channel, and
 * the master's gain the project's bus gain. M / S stay this device's and
 * are not here (`part.mix`, a clip's mute).
 */
import type { Song } from '../song';
import {
  channelTarget,
  isClipTrack,
  RETURN_KIND,
  type TimelineMix,
} from '../timeline';
import type { EngineCommands } from './engine';
import type { EngineSong } from './songParts';

/** The loudest a channel's fader goes, as the engine takes it (dB). */
export const MAX_CHANNEL_DB = 12;
/** At or below this the engine makes silence. */
export const SILENT_DB = -60;

export type ChannelKind = 'part' | 'track' | 'return';

/** One channel's fader for `channel.set`. */
export interface EngineChannel {
  kind: ChannelKind;
  /** The part's engine id, or the track's id. */
  id: string;
  /** dB, at most {@link MAX_CHANNEL_DB}. */
  gain: number;
  /** −1 … 1. */
  pan: number;
  /** Return track id → dB (only returns the song has). */
  sends: Record<string, number>;
}

export interface EngineMix {
  channels: EngineChannel[];
  /** The master's gain in dB (the project's bus), 0 when the song has none. */
  masterDb: number;
}

const clampDb = (db: number) => Math.min(MAX_CHANNEL_DB, db);

/**
 * The channels of `song`'s mix lines (the first of each channel; a line
 * whose part or track the song does not have is left out) and one for
 * every return track, with its own line's values or the defaults.
 */
export function engineMix(song: Song, engineSong: EngineSong): EngineMix {
  const tracks = (song.timeline?.tracks ?? []).filter((t) => !t.duplicate);
  const withClips = new Set(tracks.filter(isClipTrack).map((t) => t.id));
  const returns = tracks.filter((t) => t.kind === RETURN_KIND).map((t) => t.id);
  const returnSet = new Set(returns);
  const parts = new Set(engineSong.parts.map((p) => p.id));
  const lines = (song.timeline?.mixes ?? []).filter((m) => !m.duplicate);

  const channelOf = (
    kind: ChannelKind,
    id: string,
    mix: TimelineMix | undefined,
  ): EngineChannel => {
    const sends: Record<string, number> = {};
    if (kind !== 'return') {
      for (const s of mix?.sends ?? []) {
        if (returnSet.has(s.track) && !Object.hasOwn(sends, s.track))
          sends[s.track] = clampDb(s.gain);
      }
    }
    return {
      kind,
      id,
      gain: clampDb(mix?.gain ?? 0),
      pan: mix?.pan ?? 0,
      sends,
    };
  };

  let masterDb = 0;
  const channels: EngineChannel[] = [];
  const byTrack = new Map<string, TimelineMix>();
  // Two spellings of one part (`part:a%7Cb` / `part:a%7cb`) are one channel:
  // the first line wins, as with a repeated channel.
  const seenParts = new Set<string>();
  let seenMaster = false;
  for (const mix of lines) {
    const target = channelTarget(mix.channel);
    if (!target) continue;
    if (target.kind === 'master') {
      if (!seenMaster) masterDb = mix.gain ?? 0;
      seenMaster = true;
    } else if (target.kind === 'track') {
      if (!byTrack.has(target.id)) byTrack.set(target.id, mix);
    } else if (parts.has(target.id) && !seenParts.has(target.id)) {
      seenParts.add(target.id);
      channels.push(channelOf('part', target.id, mix));
    }
  }
  for (const [id, mix] of byTrack) {
    if (withClips.has(id)) channels.push(channelOf('track', id, mix));
  }
  for (const id of returns)
    channels.push(channelOf('return', id, byTrack.get(id)));
  return { channels, masterDb };
}

/** The project's bus gain (`project.set`'s, linear 0–2) for the master's dB. */
export function masterGain(db: number): number {
  if (db <= SILENT_DB) return 0;
  return Math.min(2, 10 ** (db / 20));
}

/** What the engine was sent of each channel, by `<kind>:<id>` (params as JSON). */
export type SentChannels = ReadonlyMap<string, string>;

export const channelKey = (c: Pick<EngineChannel, 'kind' | 'id'>) =>
  `${c.kind}:${c.id}`;
const keyOf = channelKey;

/**
 * `channel.set`'s params for `c`. A return's M (this device's, the MIX
 * view's) goes with it as `mute`; the other channels' M stay in `part.mix`
 * and the clips.
 */
export function channelParams(
  project: string,
  c: EngineChannel,
  muted = false,
): Record<string, unknown> {
  return {
    project,
    kind: c.kind,
    id: c.id,
    gain: c.gain,
    pan: c.pan,
    sends: c.sends,
    ...(c.kind === 'return' ? { mute: muted } : {}),
  };
}

/**
 * Puts back the channels the song no longer has (`channel.remove`), then
 * sends the ones that changed since `sent` (`channel.set`). A channel the
 * engine refused (too many tracks) is not counted as sent, so the next load
 * tries it again. `muted` = the returns this device has muted. Answers what
 * was sent and the first refusal.
 */
export async function loadChannels(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  channels: readonly EngineChannel[],
  sent: SentChannels,
  muted: ReadonlySet<string> = new Set(),
): Promise<{ sent: Map<string, string>; failed?: string }> {
  const next = new Map<string, string>();
  const keys = new Set(channels.map(keyOf));
  let failed: string | undefined;
  for (const key of sent.keys()) {
    if (keys.has(key)) continue;
    const colon = key.indexOf(':');
    await engine
      .call('channel.remove', {
        project,
        kind: key.slice(0, colon),
        id: key.slice(colon + 1),
      })
      .catch(() => {});
  }
  for (const c of channels) {
    const params = channelParams(project, c, muted.has(c.id));
    const json = JSON.stringify(params);
    const key = keyOf(c);
    if (sent.get(key) !== json) {
      try {
        await engine.call('channel.set', params);
      } catch (e) {
        failed ??= String(e);
        continue;
      }
    }
    next.set(key, json);
  }
  return { sent: next, failed };
}
