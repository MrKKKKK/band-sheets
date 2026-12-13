/**
 * Session mode (D5-3a, #231; canvas 「ICE デスクトップUI案」 › SessionStudio):
 * the pure part of the parts-and-scenes panel. A scene is a set of part
 * mutes sent at once with `part.mix`; the practice speed scales the tempo
 * the engine is given; the section chips follow the engine's position.
 */
import type { MessageKey, Translate } from '../i18n/i18n';
import {
  TICKS_PER_QUARTER,
  type EnginePart,
  type EngineSection,
} from './songParts';

/** Part id → muted. A part not listed plays. */
export type PartMutes = Readonly<Record<string, boolean>>;

export type SessionScene = 'withoutMine' | 'rhythm' | 'lead' | 'all';

export const SESSION_SCENES: readonly {
  scene: SessionScene;
  label: MessageKey;
}[] = [
  { scene: 'withoutMine', label: 'session.scene.withoutMine' },
  { scene: 'rhythm', label: 'session.scene.rhythm' },
  { scene: 'lead', label: 'session.scene.lead' },
  { scene: 'all', label: 'session.scene.all' },
];

/**
 * The mutes of a scene. 「自分のパートを抜く」 mutes only my part (nothing
 * without one), 「リズム隊だけ」 keeps drums and bass, 「メロディだけ」 the
 * lead parts, 「全部」 everything.
 */
export function sceneMutes(
  scene: SessionScene,
  parts: readonly EnginePart[],
  mine: string | null,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const p of parts) {
    out[p.id] =
      scene === 'withoutMine'
        ? p.id === mine
        : scene === 'rhythm'
          ? p.instrument !== 'drums' && p.instrument !== 'bass'
          : scene === 'lead'
            ? p.instrument !== 'lead'
            : false;
  }
  return out;
}

/** Whether the scene can be chosen (it needs the parts it keeps). */
export function sceneAvailable(
  scene: SessionScene,
  parts: readonly EnginePart[],
  mine: string | null,
): boolean {
  if (parts.length === 0) return false;
  if (scene === 'withoutMine') return parts.some((p) => p.id === mine);
  if (scene === 'rhythm')
    return parts.some(
      (p) => p.instrument === 'drums' || p.instrument === 'bass',
    );
  if (scene === 'lead') return parts.some((p) => p.instrument === 'lead');
  return true;
}

/** The scene the mutes are now (the first that matches), else null. */
export function activeScene(
  mutes: PartMutes,
  parts: readonly EnginePart[],
  mine: string | null,
): SessionScene | null {
  if (parts.length === 0) return null;
  for (const { scene } of SESSION_SCENES) {
    if (!sceneAvailable(scene, parts, mine)) continue;
    const want = sceneMutes(scene, parts, mine);
    if (parts.every((p) => Boolean(mutes[p.id]) === want[p.id])) return scene;
  }
  return null;
}

/** `part.mix`'s `parts` for every part of the song. */
export function mixParams(
  parts: readonly EnginePart[],
  mutes: PartMutes,
): Record<string, { mute: boolean }> {
  return Object.fromEntries(
    parts.map((p) => [p.id, { mute: Boolean(mutes[p.id]) }]),
  );
}

/** The name a part shows (the chart's chord parts have none of their own). */
export function partLabel(part: EnginePart, t: Translate): string {
  if (part.source === 'chords') return t('session.part.chords');
  if (part.source === 'chordBass') return t('session.part.chordBass');
  return part.name || t('session.part.unnamed');
}

/** 練習の速さ (%): 50 … 120 in steps of 5, 100 = the song's tempo. */
export const SPEED_MIN = 50;
export const SPEED_MAX = 120;
export const SPEED_STEP = 5;

export function clampSessionSpeed(pct: number): number {
  if (!Number.isFinite(pct)) return 100;
  const stepped = Math.round(pct / SPEED_STEP) * SPEED_STEP;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, stepped));
}

/** The engine's `transport.tempo` range. */
export const ENGINE_BPM_MIN = 20;
export const ENGINE_BPM_MAX = 400;

/** The tempo the engine plays at (two decimals, inside its range). */
export function speedBpm(bpm: number, pct: number): number {
  const scaled = Math.round(bpm * clampSessionSpeed(pct)) / 100;
  return Math.min(ENGINE_BPM_MAX, Math.max(ENGINE_BPM_MIN, scaled));
}

/** The engine's seconds as ticks (960 a quarter) at one tempo. */
export function tickAt(seconds: number, bpm: number): number {
  if (!(bpm > 0) || !(seconds > 0)) return 0;
  return (seconds * bpm * TICKS_PER_QUARTER) / 60;
}

/** The seconds a tick is at (for a seek to a section). */
export function secondsAt(tick: number, bpm: number): number {
  if (!(bpm > 0)) return 0;
  return (tick * 60) / (bpm * TICKS_PER_QUARTER);
}

/** The section the tick is in (the last that starts at or before it). */
export function sectionIndexAt(
  sections: readonly EngineSection[],
  tick: number,
): number {
  let at = -1;
  sections.forEach((s, i) => {
    if (s.startTick <= tick) at = i;
  });
  return sections.length > 0 ? Math.max(0, at) : -1;
}

/** How far the tick is through the song, 0 … 1. */
export function songProgress(tick: number, endTick: number): number {
  if (!(endTick > 0)) return 0;
  return Math.min(1, Math.max(0, tick / endTick));
}

/**
 * The part a number key toggles (Digit1–9 / Numpad1–9 → 0–8), or null for
 * any other key, a key with a modifier, a held key, IME input, a key typed
 * into a field or pressed inside a dialog (the settings over the session).
 */
export function numberKeyIndex(e: {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  target: EventTarget | null;
}): number | null {
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.repeat) return null;
  if (e.isComposing || e.key === 'Process') return null;
  const el = e.target as HTMLElement | null;
  if (
    el &&
    typeof el.closest === 'function' &&
    el.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], dialog',
    )
  )
    return null;
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  return m ? Number(m[1]) - 1 : null;
}

/** A part's toggle and its announcement (shared with the number keys). */
export function togglePart(
  part: EnginePart,
  mutes: PartMutes,
  t: Translate,
): { next: PartMutes; message: string } {
  const muted = !mutes[part.id];
  const name = partLabel(part, t);
  return {
    next: { ...mutes, [part.id]: muted },
    message: t(muted ? 'session.live.muted' : 'session.live.unmuted', {
      part: name,
    }),
  };
}
