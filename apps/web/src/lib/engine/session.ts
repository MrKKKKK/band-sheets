/**
 * Session mode (D5-3a, #231; canvas 「ICE デスクトップUI案」 › SessionStudio):
 * the pure part of the parts-and-scenes panel. A scene is a set of part
 * mutes sent at once with `part.mix`; the practice speed scales the tempo
 * the engine is given; the section chips follow the engine's position.
 */
import type { MessageKey, Translate } from '../i18n/i18n';
import type { SessionMidiAction, SetMidiAction } from '../midi/midi';
import {
  TICKS_PER_QUARTER,
  type EngineInstrument,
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

/**
 * The mutes a song of a setlist opens with: those of the scene chosen
 * before it (#240). None where the song cannot have it: every part plays.
 */
export function carriedMutes(
  scene: SessionScene | null,
  parts: readonly EnginePart[],
  mine: string | null,
): PartMutes {
  return scene !== null && sceneAvailable(scene, parts, mine)
    ? sceneMutes(scene, parts, mine)
    : {};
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
 * A key meant for something else: IME input, typed into a field, or pressed
 * inside a dialog (the settings over the session).
 */
export function typedElsewhere(e: {
  key: string;
  isComposing?: boolean;
  target: EventTarget | null;
}): boolean {
  if (e.isComposing || e.key === 'Process') return true;
  const el = e.target as HTMLElement | null;
  return Boolean(
    el &&
    typeof el.closest === 'function' &&
    el.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], dialog',
    ),
  );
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
  if (typedElsewhere(e)) return null;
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

/** The instruments a MIDI control mutes as one (D5-3b), with their names. */
export const SESSION_INSTRUMENTS: Readonly<
  Record<EngineInstrument, MessageKey>
> = {
  drums: 'session.instrument.drums',
  bass: 'session.instrument.bass',
  chords: 'session.instrument.chords',
  lead: 'session.instrument.lead',
};

/** What the session mode is now, as a MIDI action sees it. */
export interface SessionState {
  parts: readonly EnginePart[];
  mutes: PartMutes;
  /** 自分のパート, only when it is one of `parts`. */
  mine: string | null;
  click: boolean;
  sections: readonly EngineSection[];
  /** The section the playhead is in (-1 without sections). */
  current: number;
}

/** What a MIDI action changes, and what the live region says. */
export interface SessionActionResult {
  mutes?: PartMutes;
  /** The scene the mutes are (absent = parts turned on or off by hand). */
  scene?: SessionScene;
  click?: boolean;
  /** Seek to this tick. */
  seekTick?: number;
  message: string;
}

const INSTRUMENT_OF: Partial<Record<SessionMidiAction, EngineInstrument>> = {
  'session.mute.drums': 'drums',
  'session.mute.bass': 'bass',
  'session.mute.chords': 'chords',
  'session.mute.lead': 'lead',
};

const SCENE_OF: Partial<Record<SessionMidiAction, SessionScene>> = {
  'session.scene.withoutMine': 'withoutMine',
  'session.scene.rhythm': 'rhythm',
  'session.scene.lead': 'lead',
  'session.scene.all': 'all',
};

/**
 * A session MIDI action (D5-3b, #231; canvas SetMidi). A mute toggles every
 * part of the instrument (all muted → all play, else all muted); a scene the
 * song cannot have changes nothing; 次 / 前のセクション seek to a section's
 * start (前 from the first section goes back to its start).
 */
export function runSessionAction(
  action: Exclude<SessionMidiAction, SetMidiAction>,
  state: SessionState,
  t: Translate,
): SessionActionResult {
  const instrument = INSTRUMENT_OF[action];
  if (instrument) {
    const name = t(SESSION_INSTRUMENTS[instrument]);
    const ids = state.parts
      .filter((p) => p.instrument === instrument)
      .map((p) => p.id);
    if (ids.length === 0)
      return { message: t('session.live.noInstrument', { instrument: name }) };
    const muted = !ids.every((id) => state.mutes[id]);
    const next: Record<string, boolean> = { ...state.mutes };
    for (const id of ids) next[id] = muted;
    return {
      mutes: next,
      message: t(muted ? 'session.live.muted' : 'session.live.unmuted', {
        part: name,
      }),
    };
  }
  const scene = SCENE_OF[action];
  if (scene) {
    const label = t(
      SESSION_SCENES.find((s) => s.scene === scene)?.label ??
        'session.scene.all',
    );
    if (!sceneAvailable(scene, state.parts, state.mine))
      return { message: t('session.live.sceneUnavailable', { scene: label }) };
    return {
      mutes: sceneMutes(scene, state.parts, state.mine),
      scene,
      message: t('session.live.scene', { scene: label }),
    };
  }
  if (action === 'session.click') {
    const click = !state.click;
    return {
      click,
      message: t(click ? 'session.live.clickOn' : 'session.live.clickOff'),
    };
  }
  // 次 / 前のセクション
  const { sections, current } = state;
  if (sections.length === 0) return { message: t('session.live.noSections') };
  const to =
    action === 'session.nextSection' ? current + 1 : Math.max(0, current - 1);
  if (to >= sections.length) return { message: t('session.live.lastSection') };
  const section = sections[to];
  return {
    seekTick: section.startTick,
    message: t('session.live.section', {
      label: section.label || t('session.section.unnamed'),
    }),
  };
}
