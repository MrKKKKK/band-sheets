// Counts the keys of locales/ja.json each other locale has no wording for
// (#219, docs/roadmap.md §0.5). It reports and never fails: untranslated
// keys show in Japanese until en.json is complete. In GitHub Actions the
// report also goes to the job summary.
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '../../../locales');
const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const keys = Object.keys(read('ja.json'));
const lines = [`ja.json: ${keys.length} keys`];
for (const file of readdirSync(dir).sort()) {
  if (!file.endsWith('.json') || file.startsWith('ja.')) continue;
  const catalog = read(file);
  const missing = keys.filter(
    (k) => typeof catalog[k] !== 'string' || catalog[k] === '',
  );
  lines.push(
    `${file}: ${missing.length} of ${keys.length} keys not translated` +
      (missing.length > 0 && missing.length <= 20
        ? ` (${missing.join(', ')})`
        : ''),
  );
  if (missing.length > 0 && process.env.GITHUB_ACTIONS) {
    console.log(
      `::notice title=Missing translations::${file}: ${missing.length} keys`,
    );
  }
}
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Language files\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`,
  );
}
