import { useEffect, useState } from 'react';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import {
  MCP_PERMISSIONS,
  accessTime,
  claudeAddCommand,
  type McpCommands,
  type McpStatus,
} from '../../lib/mcp/mcp';
import styles from './AiSettings.module.css';

/** How often the page reads the status (the access log) while open. */
export const STATUS_EVERY_MS = 3000;

export type AiSettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  mcp: McpCommands;
  /** Puts text on the clipboard (tests / stories pass their own). */
  copy?: (text: string) => Promise<void>;
};

const clipboard = (text: string) => navigator.clipboard.writeText(text);

/**
 * 設定 › AI 連携（MCP） (#218, D3; canvas 「足りなかった画面（デスクトップ）」
 * SetAI): the desktop app's MCP server — whether it runs, how an AI client
 * connects (the stdio command, the 127.0.0.1 address, the config to copy),
 * what an AI may do, and what AIs did lately. The page content is meant to
 * move into D1's settings dialog (#216).
 */
export function AiSettingsDialog({
  open,
  onClose,
  mcp,
  copy = clipboard,
}: AiSettingsDialogProps) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const read = () =>
      mcp
        .status()
        .then((s) => {
          if (!cancelled) setStatus(s);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(String(e));
        });
    void read();
    const timer = window.setInterval(() => void read(), STATUS_EVERY_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, mcp]);

  const copyText = async (text: string, what: string) => {
    try {
      await copy(text);
      setLive(`${what}をコピーしました`);
    } catch {
      setLive(
        `${what}をコピーできませんでした。下の文字を選んでコピーしてください`,
      );
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="AI 連携（MCP）"
      size="lg"
      footer={<Button onClick={onClose}>閉じる</Button>}
    >
      <p className={styles.live} aria-live="polite" data-testid="ai-live">
        {live}
      </p>
      <section className={styles.card} aria-labelledby="ai-server">
        <h3 id="ai-server" className={styles.heading}>
          MCP サーバー
        </h3>
        <p className={styles.hint}>
          Claude Code・Gemini CLI など、この PC の AI
          から曲を読み、下書きを作るための入口です。AI
          の利用料はそれぞれのアカウントにかかり、band-sheets
          はサーバーを持ちません。
        </p>
        {status === null ? (
          <p className={styles.muted}>調べています…</p>
        ) : (
          <div className={styles.grid}>
            <span className={styles.muted}>状態</span>
            <div className={styles.inline} data-testid="ai-state">
              {status.running ? (
                <span className={styles.on}>動作中</span>
              ) : (
                <span className={styles.off}>止まっています</span>
              )}
              <span className={styles.hint}>
                このアプリを起動している間だけ動きます
              </span>
            </div>
            <span className={styles.muted}>つなぎ方</span>
            <div className={styles.stack}>
              <div className={styles.inline}>
                <span className={styles.tag}>stdio</span>
                <code className={styles.code}>
                  {[status.command, ...status.args].join(' ')}
                </code>
              </div>
              <div className={styles.inline}>
                <span className={styles.tag}>HTTP</span>
                <code className={styles.code}>{status.url}</code>
              </div>
              <div className={styles.inline}>
                <Button
                  variant="secondary"
                  onClick={() => void copyText(status.config, '設定')}
                >
                  設定をコピー
                </Button>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void copyText(
                      claudeAddCommand(status),
                      'Claude Code のコマンド',
                    )
                  }
                >
                  Claude Code のコマンドをコピー
                </Button>
              </div>
              <p className={styles.hint}>
                「設定をコピー」の中身は、Claude Code の .mcp.json と Gemini CLI
                の settings.json の両方にそのまま入ります。
              </p>
              <pre className={styles.config} data-testid="ai-config">
                {status.config}
              </pre>
            </div>
            <span className={styles.muted}>外からのつなぎ</span>
            <span className={styles.hint}>
              この PC（127.0.0.1）からだけ受け付けます
            </span>
          </div>
        )}
        {status?.error ? (
          <p className={styles.error} role="alert">
            {status.error}
          </p>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby="ai-permissions">
        <h3 id="ai-permissions" className={styles.heading}>
          AI にさせてよいこと
        </h3>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">できること</th>
                <th scope="col">許可</th>
              </tr>
            </thead>
            <tbody>
              {MCP_PERMISSIONS.map((p) => (
                <tr key={p.label}>
                  <td>{p.label}</td>
                  <td>
                    <span className={styles.on}>{p.allowed}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className={styles.hint}>
          曲そのもの（本線）とあなたのレイヤーは、AI
          からは変えられません。下書きを取り込むかどうかは受信箱で選びます。
        </p>
      </section>

      <section className={styles.section} aria-labelledby="ai-recent">
        <h3 id="ai-recent" className={styles.heading}>
          最近のアクセス
        </h3>
        {status && status.recent.length > 0 ? (
          <div className={styles.tableWrap}>
            <table className={styles.table} data-testid="ai-recent">
              <thead>
                <tr>
                  <th scope="col">時刻</th>
                  <th scope="col">AI</th>
                  <th scope="col">したこと</th>
                </tr>
              </thead>
              <tbody>
                {status.recent.map((a, i) => (
                  <tr key={`${a.at}-${i}`}>
                    <td>
                      <span className={styles.time}>{accessTime(a.at)}</span>
                    </td>
                    <td>{a.client}</td>
                    <td className={a.failed ? styles.failed : undefined}>
                      {a.text}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.muted}>
            {status === null ? '調べています…' : 'まだありません'}
          </p>
        )}
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </Dialog>
  );
}
