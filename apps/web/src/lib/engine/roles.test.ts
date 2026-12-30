import { describe, expect, it } from 'vitest';
import { guessRole, partRole, trackRole } from './roles';

describe('guessRole', () => {
  it.each([
    ['Vo', 'vocal'],
    ['Lead Vo', 'vocal'],
    ['歌（録音）', 'vocal'],
    ['Cho 2', 'vocal'],
    ['ハモ', 'vocal'],
    ['Kick', 'drums'],
    ['OH L', 'drums'],
    ['バスドラ', 'drums'],
    ['ドラム', 'drums'],
    ['Ba', 'bass'],
    ['Bass DI', 'bass'],
    ['ベース', 'bass'],
    ['Gt L', 'chords'],
    ['GtL', 'chords'],
    ['OHR', 'drums'],
    ['Tambourine', 'drums'],
    ['Keyboards', 'chords'],
    ['GtR', 'chords'],
    ['ギター', 'chords'],
    ['Ａｇ', 'chords'],
    ['Keys', 'chords'],
    ['Organ', 'chords'],
    ['Gt Solo', 'lead'],
    ['Sax', 'lead'],
    ['音声 1', 'other'],
    ['FX', 'other'],
    ['Board', 'other'],
    ['Bar 1', 'other'],
    ['Bal', 'other'],
    ['Vol', 'other'],
    ['Ref Lvl', 'other'],
  ])('%s → %s', (name, role) => {
    expect(guessRole(name)).toBe(role);
  });
});

describe('trackRole', () => {
  it('takes a MIDI track’s sound over its name', () => {
    expect(trackRole({ name: '歌', sound: 'drums' })).toEqual({
      role: 'drums',
      guessed: true,
    });
    expect(trackRole({ name: '歌', sound: 'drums', role: 'lead' }).role).toBe(
      'lead',
    );
  });

  it('takes the written role over the name', () => {
    expect(trackRole({ name: 'Gt', role: 'lead' })).toEqual({
      role: 'lead',
      guessed: false,
    });
    expect(trackRole({ name: 'Gt' })).toEqual({
      role: 'chords',
      guessed: true,
    });
  });

  it('gives a part its instrument', () => {
    expect(partRole('drums')).toBe('drums');
  });
});
