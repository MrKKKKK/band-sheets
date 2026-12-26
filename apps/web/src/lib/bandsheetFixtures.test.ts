/**
 * Shared `.bandsheet` fixtures of the Rust core (issue #127).
 *
 * The Rust core cuts a song file into blocks (crates/core/src/blocks.rs) by
 * the same rules as `parseSong` and `partSections`. This test writes what
 * the TS reader sees in each fixture to `<name>.summary.json` next to it
 * (a file snapshot), and the Rust test `crates/core/tests/fixtures.rs`
 * rebuilds the same summary from its blocks and compares. When a change
 * here alters a summary (`vitest -u`), the Rust side has to follow.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { partSections } from './melodyPart';
import { parseSong } from './parseSong';
import { isRawLine, type ChartLine, type SongMeta } from './song';

const FIXTURES = path.join(
  import.meta.dirname,
  '../../../../crates/core/tests/fixtures',
);

interface Summary {
  meta: SongMeta;
  chart: { kind: string; label: string; lines: string[] }[];
  parts: {
    name: string;
    preamble: string;
    sections: { label: string; header: string; body: string }[];
  }[];
  /** Only when the song has a timeline (D6-1, #242). */
  tracks?: { id: string; line: string }[];
  clips?: { id: string; line: string }[];
  mixes?: { channel: string; line: string }[];
  /** Only when the song has insert lines (D7-3). */
  inserts?: { id: string; line: string }[];
}

function lineText(line: ChartLine): string {
  if (isRawLine(line)) return line.raw;
  return line.segments
    .map((s) => (s.chord === undefined ? '' : `[${s.chord}]`) + s.lyrics)
    .join('');
}

function summarize(text: string): Summary {
  const song = parseSong(text);
  return {
    meta: song.meta,
    chart: song.chart.map((s) => ({
      kind: s.kind,
      label: s.label,
      lines: s.lines.map(lineText),
    })),
    parts: song.parts.map((p) => {
      const { preamble, sections } = partSections(p.body);
      return {
        name: p.name,
        preamble,
        sections: sections.map(({ label, header, body }) => ({
          label,
          header,
          body,
        })),
      };
    }),
    ...(song.timeline
      ? {
          tracks: song.timeline.tracks.map(({ id, line }) => ({ id, line })),
          clips: song.timeline.clips.map(({ id, line }) => ({ id, line })),
          ...(song.timeline.mixes.length > 0 && {
            mixes: song.timeline.mixes.map(({ channel, line }) => ({
              channel,
              line,
            })),
          }),
          ...(song.timeline.inserts.length > 0 && {
            inserts: song.timeline.inserts.map(({ id, line }) => ({
              id,
              line,
            })),
          }),
        }
      : {}),
  };
}

const names = readdirSync(FIXTURES)
  .filter((f) => f.endsWith('.bandsheet'))
  .sort();

describe('Rust core fixtures', () => {
  test('there are fixtures', () => {
    expect(names.length).toBeGreaterThan(0);
  });

  test.each(names)('%s', async (name) => {
    const text = readFileSync(path.join(FIXTURES, name), 'utf8');
    const json = `${JSON.stringify(summarize(text), null, 2)}\n`;
    await expect(json).toMatchFileSnapshot(
      path.join(FIXTURES, name.replace(/\.bandsheet$/, '.summary.json')),
    );
  });
});
