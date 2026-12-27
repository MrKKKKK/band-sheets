import type { ProposalState } from '../../lib/sync/editorSync';

/** Proposals of one song as a mainline device sees them (tests, stories). */
export const OWNER_STATE: ProposalState = {
  device: 'wowner',
  isMainline: true,
  inbox: [
    {
      writer: 'wtablet',
      blocks: [
        {
          id: 'chorus',
          kind: 'changed',
          place: 'chart',
          label: 'サビ',
          mainline:
            '{start_of_chorus: サビ}\n[F]いつまでも [G]歌って\n{end_of_chorus}\n',
          proposed:
            '{start_of_chorus: サビ}\n[F]いつまでも [G7]歌って\n{end_of_chorus}\n',
        },
        {
          id: 'bridge',
          kind: 'added',
          place: 'chart',
          label: 'Cメロ',
          mainline: null,
          proposed: '{start_of_bridge: Cメロ}\n[Am]ずっと\n{end_of_bridge}\n',
        },
      ],
    },
  ],
  mine: [],
  results: [],
};

/** Proposals of one song as a member's device sees them. */
export const MEMBER_STATE: ProposalState = {
  device: 'wmember',
  isMainline: false,
  inbox: [],
  mine: [
    {
      id: 'verse',
      kind: 'changed',
      place: 'chart',
      label: 'Aメロ',
      mainline: '{start_of_verse: Aメロ}\n[C]はじまり\n{end_of_verse}\n',
      proposed: '{start_of_verse: Aメロ}\n[Cmaj7]はじまり\n{end_of_verse}\n',
      state: 'unsent',
    },
    {
      id: 'chorus',
      kind: 'changed',
      place: 'chart',
      label: 'サビ',
      mainline: '{start_of_chorus: サビ}\n[F]いつまでも\n{end_of_chorus}\n',
      proposed: '{start_of_chorus: サビ}\n[Fm]いつまでも\n{end_of_chorus}\n',
      state: 'sent',
      verdict: {
        id: 'chorus',
        decision: 'declined',
        message: 'サビは明るいままにしたい',
        by: 'リーダー',
        at: new Date(2026, 11, 8, 22, 14).getTime(),
      },
    },
  ],
  results: [
    {
      id: 'chorus',
      place: 'chart',
      label: 'サビ',
      decision: 'declined',
      message: 'サビは明るいままにしたい',
      by: 'リーダー',
      at: new Date(2026, 11, 8, 22, 14).getTime(),
    },
  ],
};

/** A mainline device whose inbox holds a new form of the song (#269). */
export const ORDER_STATE: ProposalState = {
  ...OWNER_STATE,
  inbox: [
    {
      writer: 'wtablet',
      blocks: [
        {
          id: 'order:form',
          kind: 'reordered',
          place: 'order',
          label: 'form',
          mainline: 'Aメロ\nBメロ\nサビ',
          proposed: 'サビ\nAメロ\nBメロ',
          mainlineOrder: ['Aメロ', 'Bメロ', 'サビ'],
          proposedOrder: ['サビ', 'Aメロ', 'Bメロ'],
        },
      ],
    },
  ],
};
