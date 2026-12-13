# locales

The UI wording of band-sheets / ICE, one file per language, shared by the web app and the desktop app (issue #219, docs/roadmap.md §0.5).

- `ja.json` is the source: flat keys (`area.thing`) → Japanese text. Claude adds keys here when it moves wording out of the code.
- `ja.context.json` has the same keys: where each text shows (screen, button, tooltip) and what to keep as is. Read it before translating a key.
- `en.json` (and later languages) hold the translations. Translate only keys that exist in `ja.json`; leave a key out rather than writing an empty value.
- `{name}` in a text is a parameter filled in by the app: keep it, with the same name, where it fits the sentence.
- Music and app terms follow `docs/glossary.md` (L2).
- A key `en.json` lacks shows in Japanese until `en.json` has every key; after that, untranslated keys show in English.
- `npm run check-locales` (also in CI, never failing) counts the keys each language still lacks.
