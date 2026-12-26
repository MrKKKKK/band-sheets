import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import type { PluginsStatus } from '../plugins/plugins';
import { createFakeEngine } from './fakeEngine';
import {
  MAX_INSERTS,
  addInsertLine,
  bypassLine,
  chainKey,
  engineInserts,
  filterChoices,
  insertParams,
  insertsByChannel,
  loadInserts,
  moveInsertLine,
  newInsertId,
  newInsertLine,
  pluginChoices,
  withInsertState,
  unsavedInserts,
} from './inserts';
import { songToEngine } from './songParts';

const CID = '0123456789abcdef0123456789abcdef';
const UP = CID.toUpperCase();

const SONG = [
  '{title: S}',
  '',
  '{start_of_part: Bass}',
  '\\section "A"',
  ':1 C2',
  '{end_of_part}',
  '',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: rv | リバーブ | return}',
  `{x_insert: fx1 | track:a1 | vst3:${CID} | EQ}`,
  '{x_insert: fx2 | track:a1 | clap:com.x.comp | Comp | bypass: 1}',
  '{x_insert: fx3 | track:rv | clap:com.x.plate | Plate}',
  '{x_insert: fx4 | part:Bass | clap:com.x.amp | Amp}',
  '{x_insert: fx5 | master | clap:com.x.lim | Limiter}',
  '{x_insert: fx6 | track:gone | clap:com.x.a | Gone}',
  '{x_insert: fx7 | track:a1 | nothing | Broken}',
  '{x_insert: fx1 | master | clap:com.x.dup | Dup}',
  '',
].join('\n');

const read = (text = SONG) => {
  const song = parseSong(text);
  return { song, engine: songToEngine(song) };
};

describe('insertsByChannel', () => {
  it('groups the lines by channel in their order, without repeated ids', () => {
    const map = insertsByChannel(read().song.timeline);
    expect(map.get('track:a1')?.map((i) => i.id)).toEqual([
      'fx1',
      'fx2',
      'fx7',
    ]);
    expect(map.get('track:rv')?.map((i) => i.id)).toEqual(['fx3']);
    expect(map.get('master')?.map((i) => i.id)).toEqual(['fx5']);
  });
});

describe('engineInserts', () => {
  it('gives the chains of the channels the song has, plugins that read only', () => {
    const { song, engine } = read();
    const chains = engineInserts(song, engine);
    expect(chains).toEqual([
      {
        kind: 'track',
        id: 'a1',
        inserts: [
          { id: 'fx1', plugin: `vst3:${UP}`, bypass: false },
          { id: 'fx2', plugin: 'clap:com.x.comp', bypass: true },
        ],
      },
      {
        kind: 'return',
        id: 'rv',
        inserts: [{ id: 'fx3', plugin: 'clap:com.x.plate', bypass: false }],
      },
      {
        kind: 'part',
        id: engine.parts[0].id,
        inserts: [{ id: 'fx4', plugin: 'clap:com.x.amp', bypass: false }],
      },
      {
        kind: 'master',
        id: '',
        inserts: [{ id: 'fx5', plugin: 'clap:com.x.lim', bypass: false }],
      },
    ]);
  });

  it('sends at most the engine’s number of inserts a channel', () => {
    const lines = Array.from(
      { length: MAX_INSERTS + 2 },
      (_, n) => `{x_insert: f${n} | master | clap:x.${n} | F${n}}`,
    );
    const { song, engine } = read(`{title: S}\n${lines.join('\n')}\n`);
    expect(engineInserts(song, engine)[0].inserts).toHaveLength(MAX_INSERTS);
  });
});

describe('insertParams', () => {
  it('names the state blob its line names', () => {
    const state = `${'a'.repeat(64)}.state`;
    const { song, engine } = read(
      `{title: S}\n{x_track: a1 | 歌 | audio}\n{x_insert: fx1 | track:a1 | clap:x | X | state: ${state}}\n{x_insert: fx2 | track:a1 | clap:y | Y | state: nope.state}\n`,
    );
    const chains = engineInserts(song, engine);
    expect(chains[0].inserts).toEqual([
      { id: 'fx1', plugin: 'clap:x', bypass: false, state },
      { id: 'fx2', plugin: 'clap:y', bypass: false },
    ]);
    expect(insertParams('p', chains[0]).inserts).toEqual([
      { id: 'fx1', plugin: 'clap:x', state },
      { id: 'fx2', plugin: 'clap:y' },
    ]);
  });

  it('names no id for the master and says bypass only when on', () => {
    expect(
      insertParams('p', {
        kind: 'master',
        id: '',
        inserts: [
          { id: 'a', plugin: 'clap:x', bypass: false },
          { id: 'b', plugin: 'clap:y', bypass: true },
        ],
      }),
    ).toEqual({
      project: 'p',
      kind: 'master',
      inserts: [
        { id: 'a', plugin: 'clap:x' },
        { id: 'b', plugin: 'clap:y', bypass: true },
      ],
    });
    expect(
      insertParams('p', { kind: 'track', id: 'a1', inserts: [] }),
    ).toMatchObject({ id: 'a1' });
  });
});

describe('loadInserts', () => {
  it('sends what changed, empties what went and answers how they run', async () => {
    const engine = createFakeEngine();
    await engine.start();
    engine.missingPlugins.add('clap:com.x.comp');
    const { song, engine: es } = read();
    const chains = engineInserts(song, es);
    const first = await loadInserts(engine, 'p', chains, new Map());
    expect(first.failed).toBeUndefined();
    expect(first.states.get('track:a1')).toEqual([
      { id: 'fx1', state: 'running' },
      { id: 'fx2', state: 'missing' },
    ]);
    expect(Object.keys(engine.inserts.p).sort()).toEqual(
      [
        chainKey('track', 'a1'),
        'return:rv',
        `part:${es.parts[0].id}`,
        'master',
      ].sort(),
    );

    engine.calls.length = 0;
    const again = await loadInserts(engine, 'p', chains, first.sent);
    expect(engine.calls).toEqual([]);
    expect(again.states.size).toBe(0);

    const fewer = chains.filter((c) => c.kind !== 'return');
    const third = await loadInserts(engine, 'p', fewer, again.sent);
    expect(engine.calls.map((c) => c.params)).toEqual([
      { project: 'p', kind: 'return', id: 'rv', inserts: [] },
    ]);
    expect(third.states.get('return:rv')).toEqual([]);
    expect(third.sent.has('return:rv')).toBe(false);
  });

  it('counts a refused chain as not sent, so the next load tries it again', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const call = engine.call;
    let refuse = true;
    engine.call = async (method, params) => {
      if (method === 'insert.set' && refuse) throw new Error('no');
      return call(method, params);
    };
    const { song, engine: es } = read();
    const chains = engineInserts(song, es);
    const first = await loadInserts(engine, 'p', chains, new Map());
    expect(first.failed).toContain('no');
    expect(first.sent.size).toBe(0);
    refuse = false;
    const second = await loadInserts(engine, 'p', chains, first.sent);
    expect(second.sent.size).toBe(chains.length);
  });

  it('empties a chain whose last change was refused once the song takes it out', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const chain = {
      kind: 'master' as const,
      id: '',
      inserts: [{ id: 'a', plugin: 'clap:x', bypass: false }],
    };
    const first = await loadInserts(engine, 'p', [chain], new Map());
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'insert.set') throw new Error('no');
      return call(method, params);
    };
    const more = {
      ...chain,
      inserts: [...chain.inserts, { id: 'b', plugin: 'clap:y', bypass: false }],
    };
    const refused = await loadInserts(engine, 'p', [more], first.sent);
    expect(refused.failed).toContain('no');
    expect(refused.sent.get('master')).toBe(first.sent.get('master'));
    engine.call = call;
    engine.calls.length = 0;
    await loadInserts(engine, 'p', [], refused.sent);
    expect(engine.calls.map((c) => c.params)).toEqual([
      { project: 'p', kind: 'master', inserts: [] },
    ]);
  });
});

describe('loadInserts and states', () => {
  it('sends a chain waiting for its state again until the file has come', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const state = `${'b'.repeat(64)}.state`;
    engine.missingBlobs.add(state);
    const chain = {
      kind: 'master' as const,
      id: '',
      inserts: [{ id: 'a', plugin: 'clap:x', bypass: false, state }],
    };
    const first = await loadInserts(engine, 'p', [chain], new Map());
    expect(first.waiting).toBe(true);
    expect(first.states.get('master')).toEqual([{ id: 'a', state: 'waiting' }]);
    engine.missingBlobs.delete(state);
    engine.calls.length = 0;
    const second = await loadInserts(engine, 'p', [chain], first.sent);
    expect(engine.calls).toHaveLength(1);
    expect(second.waiting).toBe(false);
    expect(second.states.get('master')).toEqual([
      { id: 'a', state: 'running' },
    ]);
    engine.calls.length = 0;
    await loadInserts(engine, 'p', [chain], second.sent);
    expect(engine.calls).toEqual([]);
  });

  it('empties a waiting chain once the song takes it out', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const state = `${'c'.repeat(64)}.state`;
    engine.missingBlobs.add(state);
    const chain = {
      kind: 'master' as const,
      id: '',
      inserts: [{ id: 'a', plugin: 'clap:x', bypass: false, state }],
    };
    const first = await loadInserts(engine, 'p', [chain], new Map());
    engine.calls.length = 0;
    await loadInserts(engine, 'p', [], first.sent);
    expect(engine.calls.map((c) => c.params)).toEqual([
      { project: 'p', kind: 'master', inserts: [] },
    ]);
  });
});

describe('withInsertState', () => {
  const state = `${'d'.repeat(64)}.state`;
  it('names the state in the insert’s line, keeping its other settings', () => {
    const text = withInsertState(SONG, 'fx2', state)!;
    expect(text).toContain(
      `{x_insert: fx2 | track:a1 | clap:com.x.comp | Comp | bypass: 1 | state: ${state}}`,
    );
    expect(text.split('\n')).toHaveLength(SONG.split('\n').length);
    expect(withInsertState(text, 'fx2', state)).toBe(text);
    const other = `${'e'.repeat(64)}.state`;
    expect(withInsertState(text, 'fx2', other)).toContain(`state: ${other}`);
    expect(withInsertState(text, 'fx2', other)).not.toContain(state);
  });

  it('gives null for an insert the song no longer has', () => {
    expect(withInsertState(SONG, 'fx9', state)).toBeNull();
  });

  it('writes into the first line of a repeated id (the one that runs)', () => {
    const text = withInsertState(SONG, 'fx1', state)!;
    expect(text).toContain(`EQ | state: ${state}}`);
    expect(text).toContain('{x_insert: fx1 | master | clap:com.x.dup | Dup}');
  });
});

describe('insert lines', () => {
  it('finds a free id', () => {
    expect(newInsertId([])).toBe('fx1');
    expect(newInsertId([{ id: 'fx1' }, { id: 'fx3' }])).toBe('fx2');
  });

  it('adds a new insert after its channel’s last one', () => {
    const { song } = read();
    const map = insertsByChannel(song.timeline);
    const line = newInsertLine('fx8', 'track:rv', 'clap:com.x.dl', 'Delay');
    expect(line).toBe('{x_insert: fx8 | track:rv | clap:com.x.dl | Delay}');
    const text = addInsertLine(SONG, song.timeline, map.get('track:rv')!, line);
    const lines = text.split('\n');
    expect(lines[lines.indexOf(line) - 1]).toContain('fx3 | track:rv');
  });

  it('adds the first insert of a channel after the song’s last insert, else its mix lines', () => {
    const text =
      '{title: S}\n{x_track: a1 | 歌 | audio}\n{x_mix: track:a1 | gain: -3}\n';
    const song = parseSong(text);
    const line = newInsertLine('fx1', 'track:a1', 'clap:x', 'X');
    expect(addInsertLine(text, song.timeline, [], line)).toBe(
      `{title: S}\n{x_track: a1 | 歌 | audio}\n{x_mix: track:a1 | gain: -3}\n${line}\n`,
    );
  });

  it('moves a line by writing it again under a new id at its new place', () => {
    const { song } = read();
    const [fx1, fx2] = insertsByChannel(song.timeline).get('track:a1')!;
    const up = moveInsertLine(SONG, fx2, fx1, 'up', 'fx8')!.split('\n');
    expect(up).not.toContain(fx2.line);
    expect(up[up.indexOf(fx1.line) - 1]).toBe(
      '{x_insert: fx8 | track:a1 | clap:com.x.comp | Comp | bypass: 1}',
    );

    const remade = moveInsertLine(SONG, fx1, fx2, 'down', 'fx9')!;
    const after = remade.split('\n');
    expect(after).not.toContain(fx1.line);
    const at = after.indexOf(fx2.line);
    expect(after[at + 1]).toBe(`{x_insert: fx9 | track:a1 | vst3:${CID} | EQ}`);

    expect(moveInsertLine('{title: S}\n', fx1, fx2, 'down', 'fx9')).toBeNull();
  });

  it('turns the bypass on and off', () => {
    const { song } = read();
    const [fx1, fx2] = insertsByChannel(song.timeline).get('track:a1')!;
    expect(bypassLine(fx1, true)).toBe(
      `{x_insert: fx1 | track:a1 | vst3:${CID} | EQ | bypass: 1}`,
    );
    expect(bypassLine(fx2, false)).toBe(
      '{x_insert: fx2 | track:a1 | clap:com.x.comp | Comp}',
    );
  });
});

describe('pluginChoices', () => {
  const status: PluginsStatus = {
    paths: { vst3: [], clap: [] },
    scanning: null,
    scannedAt: 1,
    error: null,
    files: [
      {
        path: 'C:/a.vst3',
        format: 'vst3',
        state: 'ok',
        plugins: [
          {
            id: CID,
            name: 'Zeta EQ',
            vendor: 'Acme',
            format: 'vst3',
            kind: 'effect',
          },
          {
            id: CID,
            name: 'Zeta EQ',
            vendor: 'Acme',
            format: 'vst3',
            kind: 'effect',
          },
          {
            id: 'ff',
            name: 'Bad id',
            vendor: '',
            format: 'vst3',
            kind: 'effect',
          },
          {
            id: CID.replace('0', '1'),
            name: 'Synth',
            vendor: 'Acme',
            format: 'vst3',
            kind: 'instrument',
          },
        ],
      },
      {
        path: 'C:/b.clap',
        format: 'clap',
        state: 'ok',
        plugins: [
          {
            id: 'com.b.comp',
            name: 'Alpha Comp',
            vendor: 'Bee',
            format: 'clap',
            kind: 'other',
          },
        ],
      },
      {
        path: 'C:/c.clap',
        format: 'clap',
        state: 'failed',
        reason: 'crash',
        plugins: [],
      },
    ],
  } as unknown as PluginsStatus;

  it('offers the effects found once each, by name', () => {
    expect(pluginChoices(status)).toEqual([
      {
        plugin: 'clap:com.b.comp',
        name: 'Alpha Comp',
        vendor: 'Bee',
        format: 'clap',
      },
      { plugin: `vst3:${UP}`, name: 'Zeta EQ', vendor: 'Acme', format: 'vst3' },
    ]);
    expect(pluginChoices(null)).toEqual([]);
  });

  it('narrows them by name or vendor', () => {
    const all = pluginChoices(status);
    expect(filterChoices(all, 'ｚｅｔａ').map((c) => c.name)).toEqual([
      'Zeta EQ',
    ]);
    expect(filterChoices(all, 'bee').map((c) => c.name)).toEqual([
      'Alpha Comp',
    ]);
    expect(filterChoices(all, ' ')).toHaveLength(2);
  });
});

describe('unsavedInserts', () => {
  it("reads the meters' unsaved inserts of one project, by chain", () => {
    const meters = {
      unsaved: {
        workspace: {
          master: ['fx2'],
          'track:a1': ['fx1', 'fx3'],
          'part:chart:bass': ['fx4'],
          'odd:x': ['fx5'],
        },
        other: { 'return:rv': ['fx9'] },
      },
    } as unknown as Parameters<typeof unsavedInserts>[0];
    expect(unsavedInserts(meters, 'workspace')).toEqual([
      { project: 'workspace', kind: 'master', insert: 'fx2' },
      { project: 'workspace', kind: 'track', id: 'a1', insert: 'fx1' },
      { project: 'workspace', kind: 'track', id: 'a1', insert: 'fx3' },
      { project: 'workspace', kind: 'part', id: 'chart:bass', insert: 'fx4' },
    ]);
    expect(unsavedInserts(meters, 'other')).toEqual([
      { project: 'other', kind: 'return', id: 'rv', insert: 'fx9' },
    ]);
    expect(unsavedInserts(null, 'workspace')).toEqual([]);
    expect(unsavedInserts({} as never, 'workspace')).toEqual([]);
  });
});
