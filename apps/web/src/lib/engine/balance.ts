/**
 * The initial balance (D7-4, docs/mix-design.md §1 「初期バランスをそろえる」,
 * canvas 「ICE デスクトップUI案」 › Mix): each channel's loudness, measured by
 * the engine (`loudness.measure`), and a template's ratio per role give the
 * faders' first values, written as one edit.
 *
 * A template says how loud each role is, in LU from `BALANCE_ANCHOR_LUFS`.
 * The channels of one role share it: each is set `10 log10 n` lower (three
 * drum tracks of one loudness sum to the drums' level). Returns and the
 * master are left as they are.
 */
import type { Song } from '../song';
import { addMixLine, stripLine, valuesOf, type MixStrip } from './mixView';
import { replaceLines } from '../timeline';
import { MAX_CHANNEL_DB, SILENT_DB } from './mix';
import { TRACK_ROLES, partRole, trackRole, type TrackRole } from './roles';
import type { EngineSong } from './songParts';
import type { KeyValueStorage } from '../storage';

/** The furthest a role's offset goes either way (a template keeps no more). */
export const OFFSET_MAX = 60;

/** Where a role at 0 LU lands on its own (a channel's level before the master). */
export const BALANCE_ANCHOR_LUFS = -20;

export type RoleOffsets = Record<TrackRole, number>;

export interface BalanceTemplate {
  /** `band` for the one shipped, `user:<name>` for one saved here. */
  id: string;
  /** The name it was saved under; null for the shipped one (the UI names it). */
  name: string | null;
  offsets: RoleOffsets;
}

/** 「バンド標準（4リズム＋歌）」: the song on top, the rhythm close under it. */
export const BAND_STANDARD: BalanceTemplate = {
  id: 'band',
  name: null,
  offsets: { vocal: 0, drums: -1, bass: -3, lead: -3, chords: -5, other: -7 },
};

/** What `loudness.measure` answers (LUFS, null for silence). */
export interface LoudnessMeasured {
  parts: Record<string, number | null>;
  tracks: Record<string, number | null>;
  errors: { track: string; clip: string; message: string }[];
}

/** A strip that was measured, with its role. */
export interface BalanceChannel {
  strip: MixStrip;
  role: TrackRole;
  lufs: number;
}

const ownValue = <T>(r: Readonly<Record<string, T>>, key: string) =>
  Object.hasOwn(r, key) ? r[key] : undefined;

/** The track and part strips that have a loudness (not silent, measured). */
export function balanceChannels(
  strips: readonly MixStrip[],
  song: Song,
  engine: EngineSong,
  measured: LoudnessMeasured,
): BalanceChannel[] {
  const tracks = new Map(
    (song.timeline?.tracks ?? [])
      .filter((t) => !t.duplicate)
      .map((t) => [t.id, t]),
  );
  const parts = new Map(engine.parts.map((p) => [p.id, p]));
  const out: BalanceChannel[] = [];
  for (const strip of strips) {
    let role: TrackRole | undefined;
    let lufs: number | null | undefined;
    if (strip.kind === 'track') {
      const track = tracks.get(strip.id);
      if (track) role = trackRole(track).role;
      lufs = ownValue(measured.tracks, strip.id);
    } else if (strip.kind === 'part') {
      const part = parts.get(strip.id);
      if (part) role = partRole(part.instrument);
      lufs = ownValue(measured.parts, strip.id);
    }
    if (role && typeof lufs === 'number' && Number.isFinite(lufs))
      out.push({ strip, role, lufs });
  }
  return out;
}

const roleCounts = (channels: readonly BalanceChannel[]) => {
  const n = new Map<TrackRole, number>();
  for (const c of channels) n.set(c.role, (n.get(c.role) ?? 0) + 1);
  return n;
};

const tenth = (v: number) => Math.round(v * 10) / 10;

/** Each channel's fader (dB, by strip key) for `offsets`. */
export function balanceGains(
  channels: readonly BalanceChannel[],
  offsets: RoleOffsets,
): Map<string, number> {
  const counts = roleCounts(channels);
  const out = new Map<string, number>();
  for (const c of channels) {
    const share = 10 * Math.log10(counts.get(c.role) ?? 1);
    const want = BALANCE_ANCHOR_LUFS + offsets[c.role] - share;
    const db = Math.min(
      MAX_CHANNEL_DB,
      Math.max(SILENT_DB + 0.1, want - c.lufs),
    );
    out.set(c.strip.key, tenth(db));
  }
  return out;
}

/**
 * The ratios the faders give now: each role's channels summed (their
 * loudness through the fader, as powers), in LU from the anchor. A role
 * the song has no channel of keeps `base`'s.
 */
export function currentOffsets(
  channels: readonly BalanceChannel[],
  base: RoleOffsets,
): RoleOffsets {
  const power = new Map<TrackRole, number>();
  for (const c of channels) {
    if (c.strip.gain <= SILENT_DB) continue;
    // A line may say more than the fader goes (the engine takes +12).
    const gain = Math.min(MAX_CHANNEL_DB, c.strip.gain);
    const p = 10 ** ((c.lufs + gain) / 10);
    power.set(c.role, (power.get(c.role) ?? 0) + p);
  }
  const out = { ...base };
  for (const [role, p] of power) {
    const lu = 10 * Math.log10(p) - BALANCE_ANCHOR_LUFS;
    out[role] = tenth(Math.max(-OFFSET_MAX, Math.min(OFFSET_MAX, lu)));
  }
  return out;
}

/**
 * `text` with every strip of `gains` at its new fader (its line changed,
 * or a new line; other settings as written), or null when a line is no
 * longer in it. Unchanged when nothing changes.
 */
export function applyBalance(
  text: string,
  song: Song,
  strips: readonly MixStrip[],
  gains: ReadonlyMap<string, number>,
): string | null {
  const replaced: [string, string][] = [];
  const added: string[] = [];
  for (const s of strips) {
    const gain = gains.get(s.key);
    if (gain === undefined) continue;
    const line = stripLine(s, { ...valuesOf(s), gain });
    if (line === undefined) continue;
    if (s.mix) replaced.push([s.mix.line, line]);
    else added.push(line);
  }
  // New lines first: they go after the last mix line as it is written
  // now, before a replace changes it.
  let next = text;
  if (added.length > 0) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    next = addMixLine(text, song.timeline, added.join(eol));
  }
  return replaced.length > 0 ? replaceLines(next, replaced) : next;
}

// Templates saved on this device.

export const BALANCE_TEMPLATES_KEY = 'band-sheets:balance-templates';
export const BALANCE_CHOICE_KEY = 'band-sheets:balance-template';
/** The longest name a template is saved under. */
export const TEMPLATE_NAME_MAX = 40;

function readOffsets(v: unknown): RoleOffsets | null {
  if (typeof v !== 'object' || v === null) return null;
  const out = {} as RoleOffsets;
  for (const role of TRACK_ROLES) {
    const n = (v as Record<string, unknown>)[role];
    if (
      typeof n !== 'number' ||
      !Number.isFinite(n) ||
      Math.abs(n) > OFFSET_MAX
    )
      return null;
    out[role] = n;
  }
  return out;
}

/** The shipped template, then the ones saved here (by name). */
export function loadTemplates(
  storage: KeyValueStorage | null,
): BalanceTemplate[] {
  const saved: BalanceTemplate[] = [];
  try {
    const raw = storage?.getItem(BALANCE_TEMPLATES_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list)) {
      for (const item of list) {
        const name: unknown = item?.name;
        const offsets = readOffsets(item?.offsets);
        if (typeof name !== 'string' || !name.trim() || !offsets) continue;
        if (saved.some((t) => t.name === name)) continue;
        saved.push({ id: `user:${name}`, name, offsets });
      }
    }
  } catch {
    // A broken value: the shipped template only.
  }
  return [BAND_STANDARD, ...saved];
}

/**
 * Saves `offsets` under `name` (replacing the template of that name) and
 * gives the templates now; false when storage refused it.
 */
export function saveTemplate(
  storage: KeyValueStorage | null,
  name: string,
  offsets: RoleOffsets,
): { templates: BalanceTemplate[]; saved: boolean } {
  const trimmed = name.trim().slice(0, TEMPLATE_NAME_MAX);
  if (!trimmed || !readOffsets(offsets))
    return { templates: loadTemplates(storage), saved: false };
  const saved = loadTemplates(storage).filter(
    (t) => t.name !== null && t.name !== trimmed,
  );
  const list = [
    ...saved.map((t) => ({ name: t.name, offsets: t.offsets })),
    { name: trimmed, offsets },
  ];
  let ok = false;
  try {
    if (storage) {
      storage.setItem(BALANCE_TEMPLATES_KEY, JSON.stringify(list));
      ok = true;
    }
  } catch {
    ok = false;
  }
  return { templates: loadTemplates(storage), saved: ok };
}

/** The template chosen on this device (the shipped one at first). */
export function loadChoice(
  storage: KeyValueStorage | null,
  templates: readonly BalanceTemplate[],
): BalanceTemplate {
  let id: string | null = null;
  try {
    id = storage?.getItem(BALANCE_CHOICE_KEY) ?? null;
  } catch {
    id = null;
  }
  return templates.find((t) => t.id === id) ?? templates[0];
}

export function saveChoice(storage: KeyValueStorage | null, id: string): void {
  try {
    storage?.setItem(BALANCE_CHOICE_KEY, id);
  } catch {
    // Not kept: the shipped template next time.
  }
}
