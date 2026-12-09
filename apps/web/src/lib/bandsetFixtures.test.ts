/**
 * Shared `.bandset` fixtures of the Rust core (issue #178).
 *
 * `split_parent` (crates/core/src/blocks.rs) cuts a parent project's text
 * by the same rules as `parseBandset`. This test writes what the TS reader
 * sees in each `crates/core/tests/fixtures/*.bandset` to
 * `<name>.summary.json` (a file snapshot); `crates/core/tests/fixtures.rs`
 * rebuilds the same summary from the Rust blocks and compares. When a
 * change here alters a summary (`vitest -u`), the Rust side has to follow.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseBandset } from './bandset';

const FIXTURES = path.join(
  import.meta.dirname,
  '../../../../crates/core/tests/fixtures',
);

function summarize(text: string) {
  const set = parseBandset(text);
  return {
    meta: set.meta,
    songs: set.songs.map(({ song, line }) => ({ song, line })),
    other: set.other,
  };
}

const names = readdirSync(FIXTURES)
  .filter((f) => f.endsWith('.bandset'))
  .sort();

describe('Rust core .bandset fixtures', () => {
  test('there are fixtures', () => {
    expect(names.length).toBeGreaterThan(1);
  });

  test.each(names)('%s', async (name) => {
    const text = readFileSync(path.join(FIXTURES, name), 'utf8');
    const json = `${JSON.stringify(summarize(text), null, 2)}\n`;
    await expect(json).toMatchFileSnapshot(
      path.join(FIXTURES, name.replace(/\.bandset$/, '.summary.json')),
    );
  });
});
