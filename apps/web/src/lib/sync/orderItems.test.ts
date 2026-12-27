/**
 * Order items through the real core (#269, docs/block-groups-design.md):
 * the MIX view's insert move, as a line moved as it is, reaches the
 * mainline on a mainline device and is one order item until then.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { directCore } from '../../core/testing/directCore';
import { insertsByChannel, moveInsertLine } from '../engine/inserts';
import { parseSong } from '../parseSong';
import { blockPlace, changeLabel } from './proposals';
import type { SyncCore } from './syncTypes';

const SONG = `{title: S}
{x_track: a1 | 歌 | audio}
{x_insert: fx1 | track:a1 | clap:a.eq | EQ}
{x_insert: fx2 | track:a1 | clap:a.comp | Comp}
`;

let core: SyncCore;

beforeAll(async () => {
  core = await directCore();
});

describe('a moved insert', () => {
  it('is one order item that a mainline device adopts', async () => {
    const p = await core.createProject('pc-a', 'a', 'song-1', 'song');
    await p.importText(SONG);
    await p.adoptOwn();
    const [fx1, fx2] = insertsByChannel(parseSong(SONG).timeline).get(
      'track:a1',
    )!;
    const moved = moveInsertLine(SONG, fx2, fx1, 'up')!;
    await p.importText(moved);

    const mine = await p.myProposals();
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      id: 'order:inserts:track:a1',
      kind: 'reordered',
      place: 'order',
      label: 'inserts',
      part: 'track:a1',
      mainlineOrder: ['fx1', 'fx2'],
      proposedOrder: ['fx2', 'fx1'],
    });
    expect(blockPlace(mine[0])).toBe('インサートの順番（トラック a1）');
    expect(changeLabel(mine[0])).toBe('並べ替え');

    expect(await p.adoptOwn()).toBe(1);
    expect(await p.mainlineText()).toBe(moved);
    expect(await p.myProposals()).toEqual([]);
    await p.dispose();
  });
});
