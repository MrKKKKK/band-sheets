import { expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import type { ImportFile } from './audioImport';
import { FAKE_INFO } from './fakeImports';
import { importWords } from './importWords';

it('counts a stored file as read while a recording holds it', () => {
  const files: ImportFile[] = [
    { id: 0, name: 'a.wav', state: 'cancelled' },
    { id: 1, name: 'b.wav', state: 'stored', info: FAKE_INFO, blob: 'x' },
  ];
  const job = {
    batch: 1,
    target: { track: null, place: { bar: 1, beat: 1 } },
    files,
    phase: 'recording' as const,
    shown: true,
  };
  expect(
    importWords(
      { job, rows: [], canUndo: false, notice: null, open: false },
      createTranslate('ja'),
    ),
  ).toBe('b.wav を読み終わりました · 録音が終わったら置きます');
});
