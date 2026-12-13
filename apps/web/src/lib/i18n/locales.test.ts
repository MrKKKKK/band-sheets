/**
 * Keeps `locales/` consistent (#219): every key of `ja.json` has a
 * description in `ja.context.json` and is written whole somewhere in the
 * code (keys are never built from pieces); other locales hold only keys of
 * `ja.json`. Keys used in the code but missing from `ja.json` fail `tsc`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const locales = join(import.meta.dirname, '../../../../../locales');
const src = join(import.meta.dirname, '../..');
const read = (name: string) =>
  JSON.parse(readFileSync(join(locales, name), 'utf8')) as Record<
    string,
    unknown
  >;
const ja = read('ja.json');
const keys = Object.keys(ja);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'pkg' ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(test|stories)\.tsx?$/.test(e.name)
      ? [path]
      : [];
  });
}

describe('locales', () => {
  it('ja.json has a non-empty text for every key', () => {
    for (const key of keys) {
      expect(typeof ja[key], key).toBe('string');
      expect((ja[key] as string).trim(), key).not.toBe('');
    }
  });

  it('ja.context.json describes exactly the keys of ja.json', () => {
    const context = read('ja.context.json');
    expect(Object.keys(context).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(String(context[key]).trim(), key).not.toBe('');
    }
  });

  it('every key is written whole in the code', () => {
    const code = sources(src)
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    const unused = keys.filter((k) => !code.includes(`'${k}'`));
    expect(unused).toEqual([]);
  });

  it('other locales hold only keys of ja.json, as strings', () => {
    const others = readdirSync(locales).filter(
      (f) => f.endsWith('.json') && !f.startsWith('ja.'),
    );
    expect(others).toContain('en.json');
    for (const file of others) {
      const catalog = read(file);
      for (const [key, value] of Object.entries(catalog)) {
        expect(keys, `${file}: ${key}`).toContain(key);
        expect(typeof value, `${file}: ${key}`).toBe('string');
      }
    }
  });
});
