import { channelTarget } from '../timeline';
import { isMidiClip } from './midiVersions';
import type { SyncConflict } from './syncTypes';

/** A mix line's channel (`label`) in the user's words. */
function mixChannel(channel: string): string {
  const target = channelTarget(channel);
  if (!target) return channel;
  if (target.kind === 'master') return 'マスター';
  if (target.kind === 'track') return `トラック ${target.id}`;
  if (target.id === 'chart:chords') return 'コード譜のコード';
  if (target.id === 'chart:bass') return 'コード譜のベース';
  return `パート ${target.id}`;
}

/** Which order an order item (#269) changes, in the user's words. */
function orderPlace(group: string | undefined, part: string): string {
  switch (group) {
    case 'form':
      return '曲の構成（セクションの順番）';
    case 'parts':
      return 'パートの並び';
    case 'part':
      return part
        ? `パート ${part} のセクションの順番`
        : 'パートのセクションの順番';
    case 'tracks':
      return 'トラックの並び';
    case 'inserts':
      return `インサートの順番（${mixChannel(part)}）`;
    case 'songs':
      return 'セットリストの曲順';
    default:
      return '並び順';
  }
}

/** Where a conflicting block is, in the user's words. */
export function conflictPlace(c: SyncConflict): string {
  switch (c.place) {
    case 'meta':
      // A setlist's meta lines carry their name (#178).
      return c.label ? 'セットリストの名前・用途' : '曲の情報';
    case 'chart':
      return c.label ? c.label : '名前のないセクション';
    case 'section':
      return `${c.label || '名前のないセクション'}（${c.part ?? ''}）`;
    case 'part':
    case 'end':
      return `パート ${c.part ?? ''}`;
    case 'song':
      return 'セットリストの曲の行';
    case 'track':
      return `トラック ${c.label ?? ''}`;
    case 'clip':
      return `${isMidiClip(c) ? 'MIDI クリップ' : '音声クリップ'} ${c.label ?? ''}`;
    case 'mix':
      return `MIX（${mixChannel(c.label ?? '')}）`;
    case 'insert':
      return `インサート ${c.label ?? ''}`;
    case 'trivia':
    case 'line':
      return 'その他の行';
    case 'order':
      return orderPlace(c.label, c.part ?? '');
  }
}
