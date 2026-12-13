import { describe, expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import {
  activeScene,
  clampSessionSpeed,
  mixParams,
  numberKeyIndex,
  partLabel,
  sceneAvailable,
  sceneMutes,
  secondsAt,
  sectionIndexAt,
  songProgress,
  speedBpm,
  tickAt,
} from './session';
import type { EnginePart, EngineSection } from './songParts';

const part = (
  id: string,
  instrument: EnginePart['instrument'],
  source: EnginePart['source'] = 'part',
): EnginePart => ({ id, source, name: id, instrument, notes: [] });

const PARTS = [
  part('ドラム', 'drums'),
  part('ベース', 'bass'),
  part('ギター', 'chords'),
  part('歌', 'lead'),
];

const key = (code: string, over: Partial<KeyboardEvent> = {}) => ({
  code,
  key: code.slice(-1),
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  repeat: false,
  target: null,
  ...over,
});

describe('session scenes (#231 D5-3a)', () => {
  it('mutes what each scene leaves out', () => {
    expect(sceneMutes('withoutMine', PARTS, 'ギター')).toEqual({
      ドラム: false,
      ベース: false,
      ギター: true,
      歌: false,
    });
    expect(sceneMutes('rhythm', PARTS, null)).toEqual({
      ドラム: false,
      ベース: false,
      ギター: true,
      歌: true,
    });
    expect(sceneMutes('lead', PARTS, null)).toEqual({
      ドラム: true,
      ベース: true,
      ギター: true,
      歌: false,
    });
    expect(Object.values(sceneMutes('all', PARTS, null))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it('knows which scene the mutes are', () => {
    expect(activeScene({}, PARTS, null)).toBe('all');
    expect(activeScene({ ギター: true }, PARTS, 'ギター')).toBe('withoutMine');
    expect(activeScene({ ギター: true }, PARTS, null)).toBeNull();
    expect(activeScene({ ギター: true, 歌: true }, PARTS, null)).toBe('rhythm');
    expect(activeScene({}, [], null)).toBeNull();
  });

  it('offers a scene only when it has parts to keep', () => {
    expect(sceneAvailable('withoutMine', PARTS, null)).toBe(false);
    expect(sceneAvailable('withoutMine', PARTS, '歌')).toBe(true);
    expect(sceneAvailable('rhythm', [part('歌', 'lead')], null)).toBe(false);
    expect(sceneAvailable('lead', [part('ドラム', 'drums')], null)).toBe(false);
    expect(sceneAvailable('all', [], null)).toBe(false);
  });

  it('sends every part in part.mix', () => {
    expect(mixParams(PARTS.slice(0, 2), { ベース: true })).toEqual({
      ドラム: { mute: false },
      ベース: { mute: true },
    });
  });

  it('names the chart-made parts', () => {
    const t = createTranslate('ja');
    expect(partLabel(part('chart:chords', 'chords', 'chords'), t)).toBe(
      'コード（コード譜から）',
    );
    expect(partLabel(part('chart:bass', 'bass', 'chordBass'), t)).toBe(
      'ベース（コードから）',
    );
    expect(partLabel(part('ギター', 'chords'), t)).toBe('ギター');
  });
});

describe('session speed and position', () => {
  it('keeps the speed on its steps', () => {
    expect(clampSessionSpeed(87)).toBe(85);
    expect(clampSessionSpeed(10)).toBe(50);
    expect(clampSessionSpeed(200)).toBe(120);
    expect(clampSessionSpeed(Number.NaN)).toBe(100);
    expect(speedBpm(120, 90)).toBe(108);
    expect(speedBpm(97, 85)).toBe(82.45);
    expect(speedBpm(30, 50)).toBe(20);
    expect(speedBpm(380, 120)).toBe(400);
  });

  it('finds the section and the progress from the seconds', () => {
    const sections: EngineSection[] = [
      { label: 'Intro', firstBar: 1, bars: 2, startTick: 0 },
      { label: 'A', firstBar: 3, bars: 4, startTick: 7680 },
    ];
    // 120 bpm: one quarter = 0.5 s = 960 ticks.
    expect(tickAt(4, 120)).toBe(7680);
    expect(secondsAt(7680, 120)).toBe(4);
    expect(sectionIndexAt(sections, tickAt(3.9, 120))).toBe(0);
    expect(sectionIndexAt(sections, tickAt(4, 120))).toBe(1);
    expect(sectionIndexAt([], 0)).toBe(-1);
    expect(songProgress(7680, 23040)).toBeCloseTo(1 / 3);
    expect(songProgress(99999, 23040)).toBe(1);
  });

  it('reads the number keys only outside fields', () => {
    expect(numberKeyIndex(key('Digit1'))).toBe(0);
    expect(numberKeyIndex(key('Numpad9'))).toBe(8);
    expect(numberKeyIndex(key('Digit0'))).toBeNull();
    expect(numberKeyIndex(key('Digit2', { ctrlKey: true }))).toBeNull();
    expect(numberKeyIndex(key('Digit2', { repeat: true }))).toBeNull();
    const input = document.createElement('input');
    expect(numberKeyIndex(key('Digit2', { target: input }))).toBeNull();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const button = document.createElement('button');
    dialog.append(button);
    expect(numberKeyIndex(key('Digit2', { target: button }))).toBeNull();
  });
});
