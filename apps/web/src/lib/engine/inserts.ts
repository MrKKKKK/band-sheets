/**
 * The song's inserts (D7-3, docs/mix-design.md §6, §7): each channel's
 * `{x_insert:}` lines (`lib/timeline.ts`) in the order of the text, as the
 * engine takes them (`insert.set`, the whole chain of a channel), and the
 * edits the MIX view makes of them (one line edit each).
 *
 * The desktop finds each insert's plugin among the ones this device found
 * (設定 › プラグイン) and answers `missing` for the ones it lacks.
 */
import type { Song } from '../song';
import { parseSong } from '../parseSong';
import {
  RETURN_KIND,
  channelTarget,
  formatPluginRef,
  parsePluginRef,
  pluginInsertLine,
  removeLine,
  replaceLines,
  setInsertFields,
  type Timeline,
  type TimelineInsert,
} from '../timeline';
import type { PluginsStatus } from '../plugins/plugins';
import type { EngineCommands, EngineMeters, InsertEditor } from './engine';
import type { EngineSong } from './songParts';

export type InsertChannelKind = 'part' | 'track' | 'return' | 'master';

export interface EngineInsert {
  id: string;
  /** `vst3:<class id>` / `clap:<id>`, as the line names it. */
  plugin: string;
  bypass: boolean;
  /** Its `state:` blob (`<sha256>.state`, D7-3b), when its line names one. */
  state?: string;
}

/** One channel's inserts in order (`insert.set`). */
export interface EngineChain {
  kind: InsertChannelKind;
  /** The part's engine id, the track's id; '' for the master. */
  id: string;
  inserts: EngineInsert[];
}

/** How an insert runs, as the engine (and the desktop) answer it. */
export type InsertRunState =
  | 'running'
  | 'bypassed'
  | 'stopped'
  | 'failed'
  | 'missing'
  | 'waiting'
  /** Stopped by the desktop: it took the engine down (D7-3b). */
  | 'crashed';

export interface InsertState {
  id: string;
  state: InsertRunState;
  error?: string;
  stateError?: string;
  /** Its plugin's latency in frames, when it has one (D7-3c). */
  latency?: number;
}

/** The most inserts on one channel (the engine's `MAX_INSERTS`). */
export const MAX_INSERTS = 8;

/** A chain's key: the MIX view's strip key (`track:<id>`, `master`, …). */
export const chainKey = (kind: InsertChannelKind, id: string) =>
  kind === 'master' ? 'master' : `${kind}:${id}`;

/**
 * The inserts of every channel by the key of what their line names
 * (`master`, `track:<id>` (also a return's), `part:<engine id>`), in the
 * order of the text; repeated ids and unreadable channels left out.
 */
export function insertsByChannel(
  timeline: Timeline | undefined,
): Map<string, TimelineInsert[]> {
  const out = new Map<string, TimelineInsert[]>();
  for (const insert of timeline?.inserts ?? []) {
    if (insert.duplicate) continue;
    const target = channelTarget(insert.channel);
    if (!target) continue;
    const key =
      target.kind === 'master' ? 'master' : `${target.kind}:${target.id}`;
    const list = out.get(key) ?? [];
    list.push(insert);
    out.set(key, list);
  }
  return out;
}

/**
 * The chains the engine gets: every channel the song has (an audio track,
 * a return, a part of the score, the master) with an insert whose plugin
 * reads, at most {@link MAX_INSERTS} each.
 */
export function engineInserts(
  song: Song,
  engineSong: EngineSong,
): EngineChain[] {
  const lines = insertsByChannel(song.timeline);
  const usable = (list: readonly TimelineInsert[] | undefined) =>
    (list ?? [])
      .filter((i) => parsePluginRef(i.plugin))
      .slice(0, MAX_INSERTS)
      .map((i) => ({
        id: i.id,
        plugin: formatPluginRef(parsePluginRef(i.plugin)!),
        bypass: i.bypass,
        ...(i.state ? { state: i.state } : {}),
      }));
  const chains: EngineChain[] = [];
  const add = (kind: InsertChannelKind, id: string, lineKey: string) => {
    const inserts = usable(lines.get(lineKey));
    if (inserts.length > 0) chains.push({ kind, id, inserts });
  };
  for (const t of song.timeline?.tracks ?? []) {
    if (t.duplicate) continue;
    if (t.kind === 'audio') add('track', t.id, `track:${t.id}`);
    else if (t.kind === RETURN_KIND) add('return', t.id, `track:${t.id}`);
  }
  for (const p of engineSong.parts) add('part', p.id, `part:${p.id}`);
  add('master', '', 'master');
  return chains;
}

export function insertParams(
  project: string,
  chain: Pick<EngineChain, 'kind' | 'id' | 'inserts'>,
): Record<string, unknown> {
  return {
    project,
    kind: chain.kind,
    ...(chain.kind === 'master' ? {} : { id: chain.id }),
    inserts: chain.inserts.map((i) => ({
      id: i.id,
      plugin: i.plugin,
      ...(i.bypass ? { bypass: true } : {}),
      ...(i.state ? { state: i.state } : {}),
    })),
  };
}

/** What the engine was sent of each chain, by {@link chainKey} (params as JSON). */
export type SentInserts = ReadonlyMap<string, string>;

/**
 * Empties the chains the song no longer has, then sends the ones that
 * changed since `sent` (`insert.set`). Answers what was sent, how each
 * chain sent now runs, and the first refusal (a refused chain is not
 * counted as sent, so the next load tries it again). A chain with an
 * insert `waiting` (its state blob has not come, D7-3b) is not counted as
 * sent either: `waiting` says to load again a little later.
 */
export async function loadInserts(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  chains: readonly EngineChain[],
  sent: SentInserts,
): Promise<{
  sent: Map<string, string>;
  states: Map<string, InsertState[]>;
  failed?: string;
  waiting: boolean;
}> {
  const next = new Map<string, string>();
  const states = new Map<string, InsertState[]>();
  const keys = new Set(chains.map((c) => chainKey(c.kind, c.id)));
  let failed: string | undefined;
  let waiting = false;
  for (const [key, json] of sent) {
    if (keys.has(key)) continue;
    const was = JSON.parse(json || 'null') as {
      kind?: InsertChannelKind;
      id?: string;
    } | null;
    const colon = key.indexOf(':');
    const kind =
      was?.kind ?? (key === 'master' ? 'master' : key.slice(0, colon));
    const id = was?.id ?? (key === 'master' ? '' : key.slice(colon + 1));
    await engine
      .call(
        'insert.set',
        insertParams(project, {
          kind: kind as InsertChannelKind,
          id,
          inserts: [],
        }),
      )
      .catch(() => {});
    states.set(key, []);
  }
  for (const chain of chains) {
    const params = insertParams(project, chain);
    const json = JSON.stringify(params);
    const key = chainKey(chain.kind, chain.id);
    if (sent.get(key) !== json) {
      try {
        const answer = (await engine.call('insert.set', params)) as {
          inserts?: InsertState[];
        } | null;
        const list = answer?.inserts ?? [];
        states.set(key, list);
        if (list.some((i) => i.state === 'waiting')) {
          // Sent again next time ('' never matches), emptied if it goes.
          waiting = true;
          next.set(key, '');
          continue;
        }
      } catch (e) {
        failed ??= String(e);
        // Still the engine's chain: tried again on the next load, or
        // emptied if the song takes it out meanwhile.
        const was = sent.get(key);
        if (was !== undefined) next.set(key, was);
        continue;
      }
    }
    next.set(key, json);
  }
  return { sent: next, states, failed, waiting };
}

/**
 * `text` with the `state:` of insert `id` set to the blob `state` (D7-3b:
 * what the plugin's editor left), the same text when it already names it,
 * null when the song no longer has that insert.
 */
export function withInsertState(
  text: string,
  id: string,
  state: string,
): string | null {
  const insert = parseSong(text).timeline?.inserts.find(
    (i) => i.id === id && !i.duplicate,
  );
  if (!insert) return null;
  if (insert.state === state) return text;
  return replaceLines(text, [
    [insert.line, setInsertFields(insert, { state })],
  ]);
}

/** The first free id `fx<n>` among the song's inserts. */
export function newInsertId(inserts: readonly { id: string }[]): string {
  const taken = new Set(inserts.map((i) => i.id));
  let n = 1;
  while (taken.has(`fx${n}`)) n++;
  return `fx${n}`;
}

function linesOf(text: string) {
  return {
    lines: text.split(/\r?\n/),
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
}

/**
 * `text` with `line` (a new insert on a channel whose inserts are
 * `channel`) after the channel's last insert, else after the last insert
 * line, else after the last mix / clip / track line, else at the end.
 */
export function addInsertLine(
  text: string,
  timeline: Timeline | undefined,
  channel: readonly TimelineInsert[],
  line: string,
): string {
  const { lines, eol } = linesOf(text);
  const last =
    channel.at(-1)?.line ??
    timeline?.inserts.at(-1)?.line ??
    timeline?.mixes.at(-1)?.line ??
    timeline?.clips.at(-1)?.line ??
    timeline?.tracks.at(-1)?.line;
  const after = last === undefined ? -1 : lines.lastIndexOf(last);
  const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  lines.splice(after >= 0 ? after + 1 : end, 0, line);
  return lines.join(eol);
}

/** The new insert's line for a plugin chosen from this device's. */
export function newInsertLine(
  id: string,
  channel: string,
  plugin: string,
  name: string,
): string {
  return pluginInsertLine({ id, channel, plugin, name, fields: [] });
}

/**
 * `text` with `insert`'s line moved before (`up`) or after `neighbour`'s
 * (the insert next to it on its channel), written again under the new id
 * `remakeAs`: the move is then an added and a removed block, which the
 * mainline takes and a member can propose (a reorder alone is neither
 * adopted nor proposed). Null when a line is not there.
 */
export function moveInsertLine(
  text: string,
  insert: TimelineInsert,
  neighbour: TimelineInsert,
  direction: 'up' | 'down',
  remakeAs: string,
): string | null {
  const removed = removeLine(text, insert.line);
  if (!removed) return null;
  const { lines, eol } = linesOf(removed.text);
  const at = lines.indexOf(neighbour.line);
  if (at < 0) return null;
  const line = pluginInsertLine({ ...insert, id: remakeAs });
  lines.splice(direction === 'up' ? at : at + 1, 0, line);
  return lines.join(eol);
}

/** The insert's line with its bypass on or off. */
export function bypassLine(insert: TimelineInsert, on: boolean): string {
  return setInsertFields(insert, { bypass: on ? '1' : undefined });
}

/** A plugin the ＋ of a strip offers. */
export interface PluginChoice {
  /** `vst3:<class id>` / `clap:<id>`: what the line names. */
  plugin: string;
  name: string;
  vendor: string;
  format: 'vst3' | 'clap';
}

const collator = new Intl.Collator('ja', { numeric: true });

/**
 * The effects this device can insert (files that loaded; instruments are
 * not inserted, §9 5), each plugin once, by name.
 */
export function pluginChoices(status: PluginsStatus | null): PluginChoice[] {
  const seen = new Set<string>();
  const out: PluginChoice[] = [];
  for (const file of status?.files ?? []) {
    if (file.state !== 'ok') continue;
    for (const p of file.plugins) {
      if (p.kind === 'instrument') continue;
      if (p.format !== 'vst3' && p.format !== 'clap') continue;
      const ref = parsePluginRef(`${p.format}:${p.id}`);
      if (!ref) continue;
      const plugin = formatPluginRef(ref);
      if (seen.has(plugin)) continue;
      seen.add(plugin);
      out.push({ plugin, name: p.name, vendor: p.vendor, format: p.format });
    }
  }
  return out.sort((a, b) => collator.compare(a.name, b.name));
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** The choices whose name or vendor holds `query` (NFKC, case folded). */
export function filterChoices(
  choices: readonly PluginChoice[],
  query: string,
): PluginChoice[] {
  const q = fold(query.trim());
  if (!q) return [...choices];
  return choices.filter(
    (c) => fold(c.name).includes(q) || fold(c.vendor).includes(q),
  );
}

/**
 * The inserts of `project` whose plugin state changed since it was last
 * saved or loaded (the meters' `unsaved`, D7-3b), by chain and in the
 * order the engine gives; a chain key it cannot read is left out.
 */
export function unsavedInserts(
  meters: EngineMeters | null | undefined,
  project: string,
): InsertEditor[] {
  const chains = meters?.unsaved?.[project] ?? {};
  const out: InsertEditor[] = [];
  for (const [key, ids] of Object.entries(chains)) {
    const colon = key.indexOf(':');
    const kind = colon < 0 ? key : key.slice(0, colon);
    if (kind === 'master' && colon < 0) {
      for (const insert of ids) out.push({ project, kind, insert });
    } else if (
      colon > 0 &&
      (kind === 'part' || kind === 'track' || kind === 'return')
    ) {
      const id = key.slice(colon + 1);
      for (const insert of ids) out.push({ project, kind, id, insert });
    }
  }
  return out;
}
