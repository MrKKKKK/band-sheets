import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { InboxScreen } from './InboxScreen';
import { INBOX_SCAN, INBOX_SONGS, inboxState } from './inboxFixtures';

function setup(state = inboxState()) {
  const o = { onBack: vi.fn(), onOpenSong: vi.fn() };
  const user = userEvent.setup();
  render(<InboxScreen songs={INBOX_SONGS} state={state} {...o} />);
  return { ...o, user };
}

describe('InboxScreen', () => {
  it('scans on opening and lists the songs with proposals, the first one shown', () => {
    const run = vi.fn(() => Promise.resolve());
    setup(inboxState({ run }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tab', { name: '届いた提案 3' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const list = screen.getByRole('list', { name: '提案が届いている曲' });
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    expect(
      within(list).getByRole('button', { name: /夜明けの歌/ }),
    ).toHaveAttribute('aria-current', 'true');
    const detail = screen.getByRole('region', { name: '夜明けの歌への提案' });
    expect(
      within(detail).getAllByRole('group', { name: 'いまの本線' }),
    ).toHaveLength(2);
    expect(screen.getByText(/3 曲を調べました/)).toBeInTheDocument();
  });

  it('shows another song when chosen and opens it', async () => {
    const { user, onOpenSong } = setup();
    await user.click(screen.getByRole('button', { name: /きらきら星/ }));
    const detail = screen.getByRole('region', { name: 'きらきら星への提案' });
    expect(within(detail).getByText('（このブロックはまだありません）'));
    await user.click(
      within(detail).getByRole('button', { name: '曲を開く ›' }),
    );
    expect(onOpenSong).toHaveBeenCalledWith('star');
  });

  it('leaves out songs gone from the list', () => {
    render(
      <InboxScreen
        songs={INBOX_SONGS.filter((s) => s.songId !== 'dawn')}
        state={inboxState()}
        onBack={() => undefined}
        onOpenSong={() => undefined}
      />,
    );
    expect(screen.getByRole('tab', { name: '届いた提案 1' })).toBeVisible();
    expect(screen.queryByText('夜明けの歌')).toBeNull();
  });

  it('shows what I sent with 新着, and marks them seen when the tab is shown', async () => {
    const markSeen = vi.fn();
    const { user } = setup(
      inboxState(
        { markSeen },
        { sea: ['chorus@' + INBOX_SCAN.songs[2].results[1].at] },
      ),
    );
    const tab = screen.getByRole('tab', { name: '自分が送った提案（新着 1）' });
    expect(markSeen).not.toHaveBeenCalled();
    await user.click(tab);
    expect(markSeen).toHaveBeenCalled();
    const panel = screen.getByRole('tabpanel', { name: /自分が送った提案/ });
    expect(within(panel).getByText('海辺のテーマ')).toBeVisible();
    expect(within(panel).getAllByText('新着')).toHaveLength(1);
    expect(within(panel).getByText('取り込まれました')).toBeVisible();
    expect(within(panel).getByText('見送られました')).toBeVisible();
    expect(within(panel).getByText('キーが高すぎるかも')).toBeVisible();
    expect(within(panel).getByText('返事待ち')).toBeVisible();
  });

  it('starts on 自分が送った提案 when only results are new', () => {
    setup(
      inboxState({
        scan: { ...INBOX_SCAN, songs: [INBOX_SCAN.songs[2]] },
      }),
    );
    expect(
      screen.getByRole('tab', { name: '自分が送った提案（新着 2）' }),
    ).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the progress and disables 「もう一度調べる」 while scanning', () => {
    setup(inboxState({ progress: { done: 3, total: 12 } }));
    expect(screen.getByText('曲を調べています（3 / 12）')).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'もう一度調べる' }),
    ).toBeDisabled();
  });

  it('says when nothing was scanned yet, and when the scan failed', () => {
    setup(inboxState({ scan: null, failed: true }));
    expect(screen.getByText('まだ調べていません')).toBeVisible();
    expect(screen.getByText(/Drive を読めませんでした/)).toBeVisible();
  });

  it('「もう一度調べる」 scans again; 「‹ 曲の一覧」 goes back', async () => {
    const run = vi.fn(() => Promise.resolve());
    const { user, onBack } = setup(inboxState({ run }));
    await user.click(screen.getByRole('button', { name: 'もう一度調べる' }));
    expect(run).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    expect(onBack).toHaveBeenCalled();
  });
});
