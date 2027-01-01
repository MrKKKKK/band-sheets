/**
 * Tracks and audio clips of a song's timeline (D6-1, #242; design in
 * docs/timeline-design.md). Each is one top-level directive line of the
 * `.bandsheet` text, so the text stays the only source of truth and the
 * sync layer versions every clip as its own block:
 *
 * ```text
 * {x_track: t1 | 歌（録音） | audio}
 * {x_track: m1 | ドラム | midi | sound: drums | kit: ad5}
 * {x_clip: c1 | t1 | <sha256>.wav | at: サビ#1 1.1 | bar: 33.1 | in: 0 | len: 384000}
 * ```
 *
 * The Rust core cuts the same lines into blocks (`Track` / `Clip` in
 * crates/core/src/blocks.rs, `timeline_line` in syntax.rs); the shared
 * fixtures are checked from both sides (bandsheetFixtures.test.ts). Change
 * both together.
 *
 * - A line is a track / clip only when its first `|` field, trimmed, is an
 *   id (`TIMELINE_ID`); otherwise it stays an ordinary chart line.
 * - A clip's next two fields are its track's id and its blob's file name;
 *   the rest are `<key>: <value>` settings in any order. Unknown keys are
 *   kept, values that do not read count as absent.
 * - A `midi` track's clips (D11, #340, docs/midi-design.md §2) hold a
 *   `<sha256>.mid`; their `in` / `len` are ticks (960 a quarter), not frames.
 * - `tick: 480` puts a clip that much behind the beat of `at` / `bar`;
 *   `fadein: 4800` / `fadeout: 24000 fast` (frames, a curve) and
 *   `reverse: 1` are an audio clip's (D14, docs/clip-edit-design.md §2).
 * - A repeated id is read too, marked `duplicate` (not played).
 * - `{x_mix: <channel> | gain: -3.5 | pan: L20 | send: rv -12, dl -18}`
 *   (D7-1) is one channel's mix; its channel (`isMixChannel`) is its id.
 *   A return is a track of kind `return`.
 * - `{x_insert: <id> | <channel> | vst3:<class id> | <name> | state: <sha256>.state | bypass: 1}`
 *   (D7-3) is one effect plugin on a channel; a channel's inserts run in
 *   the order of their lines.
 */

/** A track's or clip's id. The Rust core checks the same pattern. */
export const TIMELINE_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** A blob's file name: its SHA-256 in hex. Never open any other name. */
export const BLOB_NAME = /^[0-9a-f]{64}\.(wav|flac)$/;
/** A MIDI clip's blob name (D11). Never open any other name. */
export const MIDI_NAME = /^[0-9a-f]{64}\.mid$/;
/** A plugin state's blob name (D7-3). Never open any other name. */
export const STATE_NAME = /^[0-9a-f]{64}\.state$/;

export type TimelineKind = 'track' | 'clip' | 'mix' | 'insert';

/** A place in the song as "bar.beat" (both from 1). */
export interface BarBeat {
  bar: number;
  beat: number;
}

/** A clip's place tied to a section: its label, which time it is, bar.beat inside it. */
export interface ClipAt extends BarBeat {
  /** '' = a section without a label. */
  label: string;
  /** 1 = the first section with this label. */
  n: number;
}

/**
 * What a channel plays, for the initial balance (D7-4, docs/mix-design.md
 * §9 の 7): a track's `role:` setting, a part's from its instrument.
 */
export const TRACK_ROLES = [
  'drums',
  'bass',
  'chords',
  'lead',
  'vocal',
  'other',
] as const;
export type TrackRole = (typeof TRACK_ROLES)[number];

export function isTrackRole(text: string): text is TrackRole {
  return (TRACK_ROLES as readonly string[]).includes(text);
}

/** What a MIDI track's notes play on (the engine's built-in sounds). */
export const MIDI_SOUNDS = ['drums', 'bass', 'chords', 'lead'] as const;
export type MidiSound = (typeof MIDI_SOUNDS)[number];

export function isMidiSound(text: string): text is MidiSound {
  return (MIDI_SOUNDS as readonly string[]).includes(text);
}

export interface TimelineTrack {
  id: string;
  name: string;
  /** `audio`, `midi` (D11), `return` (D7-1), or a kind this version does not know (kept, not played). */
  kind: string;
  /** `role: <role>` when written and known (D7-4); else guessed from the name. */
  role?: TrackRole;
  /** A `midi` track's `sound: <sound>` (`chords` when not written or not known). */
  sound?: MidiSound;
  /** A `midi` track's `kit:` as written: what its drums' notes are (the core reads it). */
  kit?: string;
  /** The line as written, without its line terminator. */
  line: string;
  /** Not the first track with this id. */
  duplicate?: true;
}

/**
 * How a fade rises: `line` evenly, `fast` most of it first, `slow` most of it
 * last (a fade out falls the mirrored way: `fast` stays up long).
 */
export type FadeCurve = 'line' | 'fast' | 'slow';
export const FADE_CURVES: readonly FadeCurve[] = ['line', 'fast', 'slow'];

export interface ClipFade {
  /** Frames of the blob; 0 = no fade, also where clips overlap. */
  frames: number;
  curve: FadeCurve;
}

export interface TimelineClip {
  id: string;
  /** The id of its track ('' when not written). */
  track: string;
  /** The blob's file name as written ('' when not written). */
  blob: string;
  /** `at`: where it was put, tied to a section. */
  at?: ClipAt;
  /** `bar`: where it was put, from the song's start. */
  bar?: BarBeat;
  /** Ticks (960 a quarter) behind that beat (D14). */
  tick?: number;
  /** Start inside the blob, in sample frames (a `.mid`: ticks). */
  in?: number;
  /** Length in sample frames (a `.mid`: ticks). */
  len?: number;
  /** The blob's sample rate (written when recording). */
  rate?: number;
  /** dB. */
  gain?: number;
  mute: boolean;
  /** Fades at the ends as heard (D14; absent = none written). */
  fadeIn?: ClipFade;
  fadeOut?: ClipFade;
  /** Its range is played backwards (D14). */
  reverse?: true;
  /** Recorded over a loop: which pass it was, from 1 (D11). */
  pass?: number;
  /** The takes recorded at once say the same (D17, `recOf`). */
  rec?: string;
  /** `[key, value]` after the third field, as written (keys lowercased). */
  fields: [string, string][];
  line: string;
  duplicate?: true;
}

/** A post-fader send of a mix line: to the return track `track`, in dB. */
export interface MixSend {
  track: string;
  gain: number;
}

export interface TimelineMix {
  /** `master`, `track:<id>`, `chart:<id>` or `part:<name>` (`isMixChannel`). */
  channel: string;
  /** dB (−60 or less = silence, at most +12 when played). */
  gain?: number;
  /** −1 (left) … 1 (right). */
  pan?: number;
  /** The sends that read, in the order written. */
  sends: MixSend[];
  /** `[key, value]` after the channel, as written (keys lowercased). */
  fields: [string, string][];
  line: string;
  duplicate?: true;
}

/** Which plugin an insert holds: `vst3:<class id>` or `clap:<plugin id>`. */
export interface PluginRef {
  format: 'vst3' | 'clap';
  id: string;
}

export interface TimelineInsert {
  id: string;
  /** Its channel as written (`isMixChannel` when it can be used). */
  channel: string;
  /** The plugin as written (`parsePluginRef` when it can be used). */
  plugin: string;
  /** The plugin's name when it was inserted (shown when it is not on this PC). */
  name: string;
  /** `state`: the blob of the plugin's state (only a `STATE_NAME`; another value stays in `fields`). */
  state?: string;
  /** `bypass: 1`: the sound goes past it. */
  bypass: boolean;
  /** `[key, value]` after the fourth field, as written (keys lowercased). */
  fields: [string, string][];
  line: string;
  duplicate?: true;
}

export interface Timeline {
  tracks: TimelineTrack[];
  clips: TimelineClip[];
  mixes: TimelineMix[];
  inserts: TimelineInsert[];
}

/** The kind of a track whose clips hold notes (D11). */
export const MIDI_KIND = 'midi';

/** Whether a track of this kind holds clips that play: audio or MIDI. */
export function isClipTrack(track: Pick<TimelineTrack, 'kind'>): boolean {
  return track.kind === 'audio' || track.kind === MIDI_KIND;
}

/** The kind of a return track (D7-1): it takes sends, holds no clips. */
export const RETURN_KIND = 'return';

/**
 * Whether `channel` names a mix line's channel (the Rust core's
 * `is_mix_channel`): `master`, `track:<id>` / `chart:<id>` (ids as
 * `TIMELINE_ID`) or `part:<name>` (not empty, no white space at its ends).
 */
export function isMixChannel(channel: string): boolean {
  if (channel === 'master') return true;
  const m = /^(track|chart|part):([^]*)$/.exec(channel);
  if (!m) return false;
  if (m[1] !== 'part') return TIMELINE_ID.test(m[2]);
  return m[2] !== '' && m[2].trim() === m[2];
}

/** A part name as a channel writes it: `%`, `|`, `{`, `}` and line breaks as `%XX`. */
function encodePartName(name: string): string {
  return name.replace(
    /[%|{}\r\n]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function decodePartName(text: string): string {
  return text.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/** The channel of an engine part (`EnginePart.id`): `chart:…` as it is, else `part:<id>`. */
export function partChannel(partId: string): string {
  return /^chart:/.test(partId) && isMixChannel(partId)
    ? partId
    : `part:${encodePartName(partId)}`;
}

/** The channel of a track (an audio track or a return). */
export function trackChannel(trackId: string): string {
  return `track:${trackId}`;
}

export const MASTER_CHANNEL = 'master';

/** What a channel names: the master, a track's id or an engine part's id. */
export function channelTarget(
  channel: string,
):
  | { kind: 'master' }
  | { kind: 'track'; id: string }
  | { kind: 'part'; id: string }
  | undefined {
  if (!isMixChannel(channel)) return undefined;
  if (channel === 'master') return { kind: 'master' };
  if (channel.startsWith('track:'))
    return { kind: 'track', id: channel.slice(6) };
  if (channel.startsWith('chart:')) return { kind: 'part', id: channel };
  return { kind: 'part', id: decodePartName(channel.slice(5)) };
}

/** The kind and id of a track / clip directive (`name` lowercased), else undefined. */
export function timelineLine(
  name: string,
  value: string | undefined,
): { kind: TimelineKind; id: string } | undefined {
  const kind =
    name === 'x_track'
      ? 'track'
      : name === 'x_clip'
        ? 'clip'
        : name === 'x_mix'
          ? 'mix'
          : name === 'x_insert'
            ? 'insert'
            : undefined;
  if (!kind || value === undefined) return undefined;
  const id = value.split('|')[0].trim();
  const ok = kind === 'mix' ? isMixChannel(id) : TIMELINE_ID.test(id);
  return ok ? { kind, id } : undefined;
}

/** "33.1" → bar 33, beat 1. */
export function parseBarBeat(text: string): BarBeat | undefined {
  const m = /^(\d{1,5})\.(\d{1,3})$/.exec(text);
  if (!m) return undefined;
  const bar = Number(m[1]);
  const beat = Number(m[2]);
  return bar >= 1 && beat >= 1 ? { bar, beat } : undefined;
}

export function formatBarBeat({ bar, beat }: BarBeat): string {
  return `${bar}.${beat}`;
}

/**
 * "サビ#1 1.1" → label サビ, the 1st, bar 1 beat 1. The last space splits off
 * the bar.beat, the last `#` before it the count, so a label may hold
 * spaces and `#`.
 */
export function parseAt(text: string): ClipAt | undefined {
  const space = text.lastIndexOf(' ');
  if (space < 0) return undefined;
  const place = parseBarBeat(text.slice(space + 1));
  const head = text.slice(0, space).trimEnd();
  const hash = head.lastIndexOf('#');
  if (!place || hash < 0) return undefined;
  const count = head.slice(hash + 1);
  if (!/^\d{1,4}$/.test(count) || Number(count) < 1) return undefined;
  return { label: head.slice(0, hash).trim(), n: Number(count), ...place };
}

export function formatAt(at: ClipAt): string {
  return `${at.label}#${at.n} ${formatBarBeat(at)}`;
}

/** "4800" → an even fade, "4800 fast" → with that curve. */
export function parseFade(text: string): ClipFade | undefined {
  const m = /^(\d{1,12})(?:\s+(fast|slow))?$/i.exec(text);
  if (!m) return undefined;
  const curve = (m[2]?.toLowerCase() ?? 'line') as FadeCurve;
  return { frames: Number(m[1]), curve };
}

export function formatFade({ frames, curve }: ClipFade): string {
  return curve === 'line' || frames === 0
    ? String(frames)
    : `${frames} ${curve}`;
}

/** A clip's place as its line writes it, for `setClipFields`. */
export function clipPlaceFields(
  at: ClipAt | undefined,
  bar: BarBeat,
  tick: number,
): { at?: string; bar: string; tick?: string } {
  return {
    at: at && formatAt(at),
    bar: formatBarBeat(bar),
    tick: tick > 0 ? String(tick) : undefined,
  };
}

/** Characters a field may not hold (they would break the line). */
function cleanField(text: string): string {
  return text.replace(/[|{}\r\n]/g, '').trim();
}

function settings(fields: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const field of fields) {
    const colon = field.indexOf(':');
    if (colon < 0) continue;
    out.push([
      field.slice(0, colon).trim().toLowerCase(),
      field.slice(colon + 1).trim(),
    ]);
  }
  return out;
}

const INTEGER = /^\d{1,12}$/;
const REC = /^[0-9a-f]{8}$/;
const DECIBELS = /^[+-]?\d{1,3}(?:\.\d+)?$/;

/** A track from its directive's value (`line` = the whole line). */
export function readTrack(
  value: string,
  line: string,
): TimelineTrack | undefined {
  const fields = value.split('|').map((f) => f.trim());
  if (!TIMELINE_ID.test(fields[0])) return undefined;
  const track: TimelineTrack = {
    id: fields[0],
    name: fields[1] ?? '',
    kind: (fields[2] ?? '').toLowerCase(),
    line,
  };
  const keys = settings(fields.slice(3));
  const setting = (key: string) => keys.find(([k]) => k === key)?.[1];
  const role = setting('role')?.toLowerCase();
  if (role !== undefined && isTrackRole(role)) track.role = role;
  if (track.kind === MIDI_KIND) {
    const sound = setting('sound')?.toLowerCase() ?? '';
    track.sound = isMidiSound(sound) ? sound : 'chords';
    const kit = setting('kit');
    if (kit) track.kit = kit;
  }
  return track;
}

/** A clip from its directive's value (`line` = the whole line). */
export function readClip(
  value: string,
  line: string,
): TimelineClip | undefined {
  const parts = value.split('|').map((f) => f.trim());
  if (!TIMELINE_ID.test(parts[0])) return undefined;
  const fields = settings(parts.slice(3));
  const clip: TimelineClip = {
    id: parts[0],
    track: parts[1] ?? '',
    blob: parts[2] ?? '',
    mute: false,
    fields,
    line,
  };
  const seen = new Set<string>();
  for (const [key, v] of fields) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'at') clip.at = parseAt(v);
    else if (key === 'bar') clip.bar = parseBarBeat(v);
    else if (key === 'tick' && INTEGER.test(v) && Number(v) > 0)
      clip.tick = Number(v);
    else if (key === 'fadein' || key === 'fadeout') {
      const fade = parseFade(v);
      if (fade) clip[key === 'fadein' ? 'fadeIn' : 'fadeOut'] = fade;
    } else if (key === 'reverse') {
      if (v === '1') clip.reverse = true;
    } else if (key === 'in' && INTEGER.test(v)) clip.in = Number(v);
    else if (key === 'len' && INTEGER.test(v)) clip.len = Number(v);
    else if (key === 'rate' && INTEGER.test(v) && Number(v) > 0)
      clip.rate = Number(v);
    else if (key === 'gain' && DECIBELS.test(v)) clip.gain = Number(v);
    else if (key === 'mute') clip.mute = v === '1';
    else if (key === 'pass' && INTEGER.test(v) && Number(v) > 0)
      clip.pass = Number(v);
    else if (key === 'rec' && REC.test(v)) clip.rec = v;
  }
  return clip;
}

/** "L20" → −0.2, "R100" → 1, "C" (or "0") → 0. */
export function parsePan(text: string): number | undefined {
  if (/^(?:C|0)$/i.test(text)) return 0;
  const m = /^([LR])([1-9]\d{0,2})$/i.exec(text);
  if (!m || Number(m[2]) > 100) return undefined;
  const v = Number(m[2]) / 100;
  return m[1].toUpperCase() === 'L' ? -v : v;
}

/** −0.2 → "L20", 0 → "C" (whole percents). */
export function formatPan(pan: number): string {
  const n = Math.round(Math.min(1, Math.max(-1, pan)) * 100);
  return n === 0 ? 'C' : n < 0 ? `L${-n}` : `R${n}`;
}

/** dB as a line writes it: at most one decimal, no "-0". */
export function formatDb(db: number): string {
  const v = Math.round(db * 10) / 10;
  return Object.is(v, -0) ? '0' : String(v);
}

/** "rv -12, dl -18" → the sends that read (a track id, then dB). */
export function parseSends(text: string): MixSend[] {
  const out: MixSend[] = [];
  for (const item of text.split(',')) {
    const m = /^(\S+)\s+(\S+)$/.exec(item.trim());
    if (m && TIMELINE_ID.test(m[1]) && DECIBELS.test(m[2]))
      out.push({ track: m[1], gain: Number(m[2]) });
  }
  return out;
}

export function formatSends(sends: readonly MixSend[]): string {
  return sends.map((s) => `${s.track} ${formatDb(s.gain)}`).join(', ');
}

/** A mix from its directive's value (`line` = the whole line). */
export function readMix(value: string, line: string): TimelineMix | undefined {
  const parts = value.split('|').map((f) => f.trim());
  if (!isMixChannel(parts[0])) return undefined;
  const fields = settings(parts.slice(1));
  const mix: TimelineMix = { channel: parts[0], sends: [], fields, line };
  const seen = new Set<string>();
  for (const [key, v] of fields) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'gain' && DECIBELS.test(v)) mix.gain = Number(v);
    else if (key === 'pan') mix.pan = parsePan(v);
    else if (key === 'send') mix.sends = parseSends(v);
  }
  if (mix.pan === undefined) delete mix.pan;
  return mix;
}

/** A new mix line. `fields` in order; empty values are left out. */
export function mixLine(mix: {
  channel: string;
  fields: [string, string][];
}): string {
  const rest = mix.fields
    .map(([k, v]) => [cleanField(k).replace(/:/g, ''), cleanField(v)])
    .filter(([k, v]) => k !== '' && v !== '')
    .map(([k, v]) => `${k}: ${v}`);
  return `{x_mix: ${[mix.channel, ...rest].join(' | ')}}`;
}

/** The mix's line with several settings changed (`setClipFields`' rules). */
export function setMixFields(
  mix: TimelineMix,
  changes: Readonly<Record<string, string | undefined>>,
): string {
  return mixLine({ ...mix, fields: changedFields(mix.fields, changes) });
}

/** "vst3:0123…" / "clap:org.x.y" → the plugin; a VST3 class id is 32 hex digits. */
export function parsePluginRef(text: string): PluginRef | undefined {
  const m = /^(vst3|clap):(\S+)$/i.exec(text);
  if (!m) return undefined;
  const format = m[1].toLowerCase() as PluginRef['format'];
  if (format === 'vst3' && !/^[0-9A-Fa-f]{32}$/.test(m[2])) return undefined;
  return { format, id: format === 'vst3' ? m[2].toUpperCase() : m[2] };
}

export function formatPluginRef(plugin: PluginRef): string {
  return `${plugin.format}:${plugin.id}`;
}

/** An insert from its directive's value (`line` = the whole line). */
export function readInsert(
  value: string,
  line: string,
): TimelineInsert | undefined {
  const parts = value.split('|').map((f) => f.trim());
  if (!TIMELINE_ID.test(parts[0])) return undefined;
  const fields = settings(parts.slice(4));
  const insert: TimelineInsert = {
    id: parts[0],
    channel: parts[1] ?? '',
    plugin: parts[2] ?? '',
    name: parts[3] ?? '',
    bypass: false,
    fields,
    line,
  };
  const seen = new Set<string>();
  for (const [key, v] of fields) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'state' && STATE_NAME.test(v)) insert.state = v;
    else if (key === 'bypass') insert.bypass = v === '1';
  }
  return insert;
}

/** A new `{x_insert:}` line. `fields` in order; empty values are left out. */
export function pluginInsertLine(insert: {
  id: string;
  channel: string;
  plugin: string;
  name: string;
  fields: [string, string][];
}): string {
  const rest = insert.fields
    .map(([k, v]) => [cleanField(k).replace(/:/g, ''), cleanField(v)])
    .filter(([k, v]) => k !== '' && v !== '')
    .map(([k, v]) => `${k}: ${v}`);
  return `{x_insert: ${[insert.id, cleanField(insert.channel), cleanField(insert.plugin), cleanField(insert.name), ...rest].join(' | ')}}`;
}

/** The insert's line with several settings changed (`setClipFields`' rules) and, when given, another channel. */
export function setInsertFields(
  insert: TimelineInsert,
  changes: Readonly<Record<string, string | undefined>>,
  channel?: string,
): string {
  return pluginInsertLine({
    ...insert,
    channel: channel ?? insert.channel,
    fields: changedFields(insert.fields, changes),
  });
}

/** Marks every track / clip / mix / insert after the first of its id. */
export function markDuplicates(timeline: Timeline): void {
  const idOf = (item: { id?: string; channel?: string }) =>
    item.id ?? item.channel ?? '';
  for (const list of [
    timeline.tracks,
    timeline.clips,
    timeline.mixes,
    timeline.inserts,
  ]) {
    const seen = new Set<string>();
    for (const item of list) {
      const id = idOf(item);
      if (seen.has(id)) item.duplicate = true;
      else seen.add(id);
    }
  }
}

/** Whether a clip's blob name is one the app may open. */
export function blobNameOk(blob: string): boolean {
  return BLOB_NAME.test(blob);
}

/**
 * What the clips of one recording say they are (`rec`, D17): the beginning
 * of its first file's name. Never a number counted up: two devices recording
 * at once would take the same.
 */
export function recOf(firstBlob: string): string {
  return firstBlob.slice(0, 8);
}

/** A new track line. */
export function trackLine(track: {
  id: string;
  name: string;
  kind: string;
  sound?: MidiSound;
  kit?: string;
}): string {
  const { id, name, kind, sound, kit } = track;
  const fields = [id, cleanField(name), cleanField(kind)];
  if (sound) fields.push(`sound: ${sound}`);
  if (kit) fields.push(`kit: ${cleanField(kit)}`);
  return `{x_track: ${fields.join(' | ')}}`;
}

/** A new clip line. `fields` in order; empty values are left out. */
export function clipLine(clip: {
  id: string;
  track: string;
  blob: string;
  fields: [string, string][];
}): string {
  const rest = clip.fields
    .map(([k, v]) => [cleanField(k).replace(/:/g, ''), cleanField(v)])
    .filter(([k, v]) => k !== '' && v !== '')
    .map(([k, v]) => `${k}: ${v}`);
  return `{x_clip: ${[clip.id, cleanField(clip.track), cleanField(clip.blob), ...rest].join(' | ')}}`;
}

/**
 * The clip's line with setting `key` set to `value` (undefined removes
 * it). The first field of that key changes in place, later repeats go;
 * every other field stays as written.
 */
export function setClipField(
  clip: TimelineClip,
  key: string,
  value: string | undefined,
): string {
  return setClipFields(clip, { [key]: value });
}

/**
 * The clip's line with several settings changed at once (`setClipField`'s
 * rules for each; a key not written before is added at the end) and, when
 * `track` is given, its track.
 */
export function setClipFields(
  clip: TimelineClip,
  changes: Readonly<Record<string, string | undefined>>,
  track?: string,
): string {
  const fields = changedFields(clip.fields, changes);
  return clipLine({ ...clip, track: track ?? clip.track, fields });
}

/** `fields` with `changes` applied: the first of a key changes in place, its repeats go, a new key goes last. */
function changedFields(
  written: readonly [string, string][],
  changes: Readonly<Record<string, string | undefined>>,
): [string, string][] {
  const done = new Set<string>();
  const fields: [string, string][] = [];
  for (const [k, v] of written) {
    if (!Object.hasOwn(changes, k)) fields.push([k, v]);
    else if (!done.has(k)) {
      done.add(k);
      const value = changes[k];
      if (value !== undefined) fields.push([k, value]);
    }
  }
  for (const [k, value] of Object.entries(changes))
    if (!done.has(k) && value !== undefined) fields.push([k, value]);
  return fields;
}

/** The text's lines and its line end (a song saved with CRLF keeps it). */
function linesOf(text: string): { lines: string[]; eol: string } {
  return {
    lines: text.split(/\r?\n/),
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
}

/**
 * `text` with its first line equal to `line` replaced by `next` (several
 * lines at once with `replaceLines`); null when the line is not there (the
 * text changed meanwhile).
 */
export function replaceLines(
  text: string,
  changes: readonly (readonly [line: string, next: string])[],
): string | null {
  const { lines, eol } = linesOf(text);
  const taken = new Set<number>();
  for (const [line, next] of changes) {
    const at = lines.findIndex((l, i) => l === line && !taken.has(i));
    if (at < 0) return null;
    taken.add(at);
    lines[at] = next;
  }
  return lines.join(eol);
}

/**
 * `text` with its first line equal to `line` replaced by `next`, one line
 * each; null when it is not there.
 */
export function replaceWithLines(
  text: string,
  line: string,
  next: readonly string[],
): string | null {
  const { lines, eol } = linesOf(text);
  const at = lines.indexOf(line);
  if (at < 0) return null;
  lines.splice(at, 1, ...next);
  return lines.join(eol);
}

/**
 * `text` with each of the lines replaced by others (none = it goes); null
 * when one is not there.
 */
export function replaceLineGroups(
  text: string,
  groups: readonly (readonly [line: string, next: readonly string[]])[],
): string | null {
  const { lines, eol } = linesOf(text);
  const next = new Map<number, readonly string[]>();
  for (const [line, group] of groups) {
    const at = lines.findIndex((l, i) => l === line && !next.has(i));
    if (at < 0) return null;
    next.set(at, group);
  }
  return lines.flatMap((l, i) => next.get(i) ?? [l]).join(eol);
}

/** `text` without its first line equal to `line`, and where it was; null when it is not there. */
export function removeLine(
  text: string,
  line: string,
): { text: string; index: number } | null {
  const { lines, eol } = linesOf(text);
  const index = lines.indexOf(line);
  if (index < 0) return null;
  lines.splice(index, 1);
  return { text: lines.join(eol), index };
}

/** `text` with `line` put back as line `index` (0-based; past the end: before a last empty line). */
export function insertLine(text: string, index: number, line: string): string {
  const { lines, eol } = linesOf(text);
  const last = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  lines.splice(Math.min(index, last), 0, line);
  return lines.join(eol);
}

// --- Editing tracks (D6-3b, docs/arrange-design.md §4) --------------------

/** A track's name as a line keeps it: without `|` `{` `}` or line breaks, trimmed. */
export function cleanTrackName(name: string): string {
  return cleanField(name);
}

/** The first free number n for a new audio track `a<n>` (its name uses it too). */
export function newTrackNumber(
  tracks: readonly TimelineTrack[],
  letter: 'a' | 'm' = 'a',
): number {
  const taken = new Set(tracks.map((t) => t.id));
  let n = 1;
  while (taken.has(`${letter}${n}`)) n++;
  return n;
}

/**
 * `text` with `line` (a new track) after the last track line, else before
 * the first clip line, else at the end.
 */
export function addTrackLine(
  text: string,
  timeline: Timeline | undefined,
  line: string,
): string {
  const { lines, eol } = linesOf(text);
  const last = timeline?.tracks.at(-1)?.line;
  const firstClip = timeline?.clips[0]?.line;
  const after = last === undefined ? -1 : lines.lastIndexOf(last);
  const before = firstClip === undefined ? -1 : lines.indexOf(firstClip);
  const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  lines.splice(after >= 0 ? after + 1 : before >= 0 ? before : end, 0, line);
  return lines.join(eol);
}

/**
 * The track's line with its name changed; every other field as written.
 * Undefined when the name is empty once cleaned.
 */
export function renameTrackLine(
  track: TimelineTrack,
  name: string,
): string | undefined {
  const clean = cleanField(name);
  const m = /^(\s*\{[^:]*:)([^]*?)(\}\s*)$/.exec(track.line);
  if (!clean || !m) return undefined;
  const fields = m[2].split('|');
  if (fields.length < 2) fields.push('');
  if (fields.length === 2) fields[0] = `${fields[0].trimEnd()} `;
  fields[1] = fields.length > 2 ? ` ${clean} ` : ` ${clean}`;
  return `${m[1]}${fields.join('|')}${m[3]}`;
}

/** The track's line with one setting changed (undefined takes it off). */
function setTrackSetting(
  track: TimelineTrack,
  key: 'role' | 'sound' | 'kit',
  value: string | undefined,
): string | undefined {
  const m = /^(\s*\{[^:]*:)([^]*?)(\}\s*)$/.exec(track.line);
  if (!m) return undefined;
  const fields = m[2].split('|');
  while (value !== undefined && fields.length < 3) {
    fields[fields.length - 1] = `${fields[fields.length - 1].trimEnd()} `;
    fields.push(' ');
  }
  const isIt = (f: string) =>
    f.split(':', 1)[0].trim().toLowerCase() === key && f.includes(':');
  let placed = false;
  const kept = fields.filter((f, i) => {
    if (i < 3 || !isIt(f)) return true;
    if (placed || value === undefined) return false;
    placed = true;
    return true;
  });
  const out = kept.map((f, i) =>
    i >= 3 && isIt(f) && value !== undefined ? ` ${key}: ${value} ` : f,
  );
  if (!placed && value !== undefined) {
    out[out.length - 1] = `${out[out.length - 1].trimEnd()} `;
    out.push(` ${key}: ${value}`);
  }
  const last = out.length - 1;
  out[last] = out[last].trimEnd();
  return `${m[1]}${out.join('|')}${m[3]}`;
}

/**
 * The track's line with `role: <role>` (undefined takes it off): the first
 * `role:` setting changes in place, repeats go, a new one goes at the end;
 * every other field as written (D7-4).
 */
export function setTrackRoleLine(
  track: TimelineTrack,
  role: TrackRole | undefined,
): string | undefined {
  return setTrackSetting(track, 'role', role);
}

/** The line of a MIDI track with its sound changed; the rest as written. */
export function setTrackSoundLine(
  track: TimelineTrack,
  sound: MidiSound,
): string | undefined {
  return setTrackSetting(track, 'sound', sound);
}

/** The line of a drum track with the kit it was played on (§6). */
export function setTrackKitLine(
  track: TimelineTrack,
  kit: string,
): string | undefined {
  return setTrackSetting(track, 'kit', cleanField(kit) || undefined);
}

/**
 * `text` without the track's line and, unless another track keeps its id,
 * without its clips' lines: one edit. Null when the track line is not there.
 */
export function removeTrackLines(
  text: string,
  timeline: Timeline,
  track: TimelineTrack,
): string | null {
  const { lines, eol } = linesOf(text);
  const at = lines.indexOf(track.line);
  if (at < 0) return null;
  lines.splice(at, 1);
  const kept = timeline.tracks.some((t) => t !== track && t.id === track.id);
  if (!kept) {
    for (const clip of timeline.clips) {
      if (clip.track !== track.id) continue;
      const i = lines.indexOf(clip.line);
      if (i >= 0) lines.splice(i, 1);
    }
  }
  return lines.join(eol);
}

/**
 * `text` with the track lines reordered: `track` put before `before` (null =
 * after every track). `tracks` = the tracks to reorder among, in the text's
 * order (other track lines stay where they are). The track lines keep their places in the text; only
 * which track is on which of them changes. Null when a line is not there.
 */
export function moveTrackLine(
  text: string,
  tracks: readonly TimelineTrack[],
  track: TimelineTrack,
  before: TimelineTrack | null,
): string | null {
  if (!tracks.includes(track)) return null;
  const { lines, eol } = linesOf(text);
  const slots: number[] = [];
  for (const t of tracks) {
    const i = lines.findIndex((l, j) => l === t.line && !slots.includes(j));
    if (i < 0) return null;
    slots.push(i);
  }
  const order = tracks.filter((t) => t !== track);
  const at = before ? order.indexOf(before) : order.length;
  if (at < 0) return null;
  order.splice(at, 0, track);
  // `tracks` are in text order, so the slots are too: each gets the track
  // now at its place.
  slots.forEach((slot, i) => {
    lines[slot] = order[i].line;
  });
  return lines.join(eol);
}
