/** How the arrange view says where a clip is, off the beat too (D14, #335). */
import type { FadeSide } from './clipEdit';
import type { MessageKey, Translate } from './i18n/i18n';
import type { EngineSong } from './engine/songParts';
import { placeOfTick, tickOf } from './engine/timeline';
import type { FadeCurve } from './timeline';

export const CURVE_KEYS: Record<FadeCurve, MessageKey> = {
  line: 'arrange.fade.line',
  fast: 'arrange.fade.fast',
  slow: 'arrange.fade.slow',
};
export const SIDE_KEYS: Record<FadeSide, MessageKey> = {
  in: 'arrange.fade.in',
  out: 'arrange.fade.out',
};

/** How far after its beat `tick` is, in beats (「0.5」); undefined on a beat. */
export function offBeat(song: EngineSong, tick: number): string | undefined {
  const whole = Math.round(tick);
  const place = placeOfTick(song, whole);
  const start = tickOf(song, place);
  const off = whole - start;
  if (off === 0) return undefined;
  const beat = tickOf(song, { ...place, beat: place.beat + 1 }) - start;
  const shown = Math.round((off / beat) * 100) / 100;
  return String(Math.min(0.99, Math.max(0.01, shown)));
}

/** 「9 小節 2 拍目」, 「9 小節 2 拍目から 0.5 拍後ろ」. */
export function placeText(
  song: EngineSong,
  tick: number,
  t: Translate,
): string {
  const { bar, beat } = placeOfTick(song, Math.round(tick));
  const at = { bar: String(bar), beat: String(beat) };
  const beats = offBeat(song, tick);
  return beats
    ? t('arrange.place.off', { ...at, beats })
    : t('arrange.inspector.bar', at);
}

/** 「+6.3」, 「−2.0」, 「0.0」: decibels as they are read out and shown. */
export function signedDb(db: number): string {
  const text = Math.abs(db).toFixed(1);
  return Number(text) === 0 ? text : `${db < 0 ? '−' : '+'}${text}`;
}
