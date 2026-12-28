import { describe, expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import {
  activeScene,
  carriedMutes,
  clampSessionSpeed,
  mixParams,
  numberKeyIndex,
  partLabel,
  runSessionAction,
  sceneAvailable,
  sceneMutes,
  secondsAt,
  sectionIndexAt,
  songProgress,
  speedBpm,
  tickAt,
  type SessionState,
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

  it('carries a scene to a song that can have it (#240)', () => {
    expect(carriedMutes('withoutMine', PARTS, '歌')).toEqual(
      sceneMutes('withoutMine', PARTS, '歌'),
    );
    expect(carriedMutes('withoutMine', PARTS, null)).toEqual({});
    expect(carriedMutes(null, PARTS, '歌')).toEqual({});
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

describe('runSessionAction (D5-3b)', () => {
  const t = createTranslate('ja');
  const parts = [
    part('Drums', 'drums'),
    part('Bass', 'bass'),
    part('Lead', 'lead'),
    part('Lead 2', 'lead'),
  ];
  const sections = [
    { label: 'A', firstBar: 1, bars: 2, startTick: 0 },
    { label: '', firstBar: 3, bars: 2, startTick: 7680 },
  ];
  const state: SessionState = {
    parts,
    mutes: {},
    mine: null,
    click: false,
    sections,
    current: 0,
  };

  it('mutes every part of an instrument, then lets them play', () => {
    const r = runSessionAction('session.mute.lead', state, t);
    expect(r.mutes).toEqual({ Lead: true, 'Lead 2': true });
    expect(r.message).toBe('「メロディ」をミュートしました');
    // One of them muted already: all muted.
    expect(
      runSessionAction(
        'session.mute.lead',
        { ...state, mutes: { Lead: true } },
        t,
      ).mutes,
    ).toEqual({ Lead: true, 'Lead 2': true });
    const back = runSessionAction(
      'session.mute.lead',
      { ...state, mutes: { Lead: true, 'Lead 2': true, Drums: true } },
      t,
    );
    expect(back.mutes).toEqual({ Lead: false, 'Lead 2': false, Drums: true });
    expect(back.message).toBe('「メロディ」を鳴らします');
  });

  it('says when the song has no part of the instrument', () => {
    const r = runSessionAction('session.mute.chords', state, t);
    expect(r.mutes).toBeUndefined();
    expect(r.message).toBe('この曲にはコードのパートがありません');
  });

  it('chooses scenes the song can have', () => {
    const r = runSessionAction('session.scene.rhythm', state, t);
    expect(r.mutes).toEqual({
      Drums: false,
      Bass: false,
      Lead: true,
      'Lead 2': true,
    });
    expect(r.scene).toBe('rhythm');
    expect(r.message).toBe('シーン「リズム隊だけ」にしました');
    const none = runSessionAction('session.scene.withoutMine', state, t);
    expect(none.mutes).toBeUndefined();
    expect(none.message).toBe(
      'この曲ではシーン「自分のパートを抜く」を選べません',
    );
    expect(
      runSessionAction(
        'session.scene.withoutMine',
        { ...state, mine: 'Bass' },
        t,
      ).mutes,
    ).toMatchObject({ Bass: true, Drums: false });
  });

  it('turns the click on and off', () => {
    expect(runSessionAction('session.click', state, t)).toEqual({
      click: true,
      message: 'クリックを鳴らします',
    });
    expect(
      runSessionAction('session.click', { ...state, click: true }, t),
    ).toEqual({ click: false, message: 'クリックを止めました' });
  });

  it('moves between sections', () => {
    expect(runSessionAction('session.nextSection', state, t)).toEqual({
      seekTick: 7680,
      message: '「（名前なし）」へ移りました',
    });
    expect(
      runSessionAction('session.nextSection', { ...state, current: 1 }, t),
    ).toEqual({ message: '最後のセクションです' });
    expect(
      runSessionAction('session.prevSection', { ...state, current: 1 }, t)
        .seekTick,
    ).toBe(0);
    // 前 from the first section: back to its start.
    expect(runSessionAction('session.prevSection', state, t).seekTick).toBe(0);
    expect(
      runSessionAction('session.nextSection', { ...state, sections: [] }, t),
    ).toEqual({ message: 'セクションがありません' });
  });
});
