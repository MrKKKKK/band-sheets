/**
 * The desktop settings' pages (#216 D1-2; canvas 「ICE デスクトップUI案」 ›
 * 設定). `DesktopSettingsDialog` shows them in this order.
 */

export type DesktopSettingsPage =
  | 'general'
  | 'sheet'
  | 'audio'
  | 'midi'
  | 'sync'
  | 'ai'
  | 'plugins'
  | 'shortcuts';

export type DesktopSettingsPageInfo = {
  id: DesktopSettingsPage;
  label: string;
  /** Not built yet: the stage that builds it, and what it will hold. */
  later?: { stage: string; what: string };
};

/** The pages in the canvas' order (「ICE デスクトップUI案」 › 設定). */
export const DESKTOP_SETTINGS_PAGES: readonly DesktopSettingsPageInfo[] = [
  {
    id: 'general',
    label: '一般・言語',
    later: {
      stage: '言語ファイル（L1）のあと',
      what: '表示言語、音楽用語の表記（日本式・英語式）、親プロジェクトの呼び方',
    },
  },
  { id: 'sheet', label: '譜面の表示' },
  {
    id: 'audio',
    label: 'オーディオ',
    later: {
      stage: 'D5',
      what: '音を出す機器と録音の入力、バッファの大きさ',
    },
  },
  { id: 'midi', label: 'MIDI・操作の割り当て' },
  { id: 'sync', label: '同期・端末' },
  {
    id: 'ai',
    label: 'AI 連携（MCP）',
    later: {
      stage: 'D3',
      what: 'AI ツール（Claude Code・Gemini CLI など）とのつなぎ方と、AI が書いた下書きの扱い',
    },
  },
  {
    id: 'plugins',
    label: 'プラグイン',
    later: {
      stage: 'D7',
      what: 'VST3・CLAP プラグインを探すフォルダと、読み込んだプラグインの一覧',
    },
  },
  {
    id: 'shortcuts',
    label: 'ショートカット',
    later: {
      stage: 'あとの段',
      what: 'キーボードショートカットの一覧と割り当て',
    },
  },
];
