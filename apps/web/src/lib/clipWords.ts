/** How the arrange view says where a clip is, off the beat too (D14, #335). */
import type { Translate } from './i18n/i18n';
import type { EngineSong } from './engine/songParts';
import { placeOfTick, tickOf } from './engine/timeline';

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
