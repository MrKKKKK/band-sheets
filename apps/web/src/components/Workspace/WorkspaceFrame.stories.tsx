import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, within } from 'storybook/test';
import type { EngineCommands } from '../../lib/engine/engine';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import type { SongEntry } from '../../lib/syncTypes';
import type { WorkspaceView } from '../../lib/workspace';
import { ProjectSideView } from './ProjectSideView';
import { WorkspaceFrame } from './WorkspaceFrame';

const at = '2026-12-13T09:00:00.000Z';
const entry = (
  songId: string,
  title: string,
  extra: Partial<SongEntry> = {},
): SongEntry => ({
  songId,
  title,
  summary: '',
  parts: '',
  modifiedTime: at,
  ...extra,
});

const songs: SongEntry[] = [
  entry('set-1', '2026冬ライブ'),
  entry('s1', 'スラーの確認'),
  entry('s2', '帰り道'),
  entry('s3', '週末ブルース'),
  entry('k1', '無題のスケッチ', { sketch: true }),
];

function Frame({
  onOpen,
  onOpenSettings,
  engine = null,
}: {
  onOpen: (id: string) => void;
  onOpenSettings: () => void;
  engine?: EngineCommands | null;
}) {
  const [view, setView] = useState<WorkspaceView>('score');
  return (
    <WorkspaceFrame
      title="スラーの確認"
      transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
      place="同期フォルダに保存"
      view={view}
      onView={setView}
      inboxCount={2}
      onOpenSettings={onOpenSettings}
      engine={engine}
      side={
        <ProjectSideView
          songs={songs}
          currentId="s1"
          order="title"
          onOpen={onOpen}
          onExpand={() => undefined}
        />
      }
    >
      <main style={{ padding: 24 }}>
        <h1 style={{ marginTop: 0 }}>
          {view === 'score' ? '譜面のビュー' : '受信箱のビュー'}
        </h1>
        <p>ここに Web 版の部品（ビューアー・エディタ・受信箱）が入ります。</p>
      </main>
    </WorkspaceFrame>
  );
}

const meta = {
  title: 'Desktop/WorkspaceFrame',
  component: Frame,
  parameters: { layout: 'fullscreen' },
  args: { onOpen: fn(), onOpenSettings: fn() },
} satisfies Meta<typeof Frame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('activity-score')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(c.getByTestId('activity-arrange')).toBeDisabled();
    await expect(c.getByTestId('activity-inbox')).toHaveTextContent('2');
    await userEvent.click(c.getByTestId('activity-inbox'));
    await expect(
      c.getByRole('heading', { name: '受信箱のビュー' }),
    ).toBeVisible();
    const side = c.getByRole('complementary', { name: '曲一覧' });
    await userEvent.click(within(side).getByRole('button', { name: '帰り道' }));
    await expect(args.onOpen).toHaveBeenCalledWith('s2');
    await userEvent.type(within(side).getByRole('searchbox'), 'ブルース');
    await expect(
      within(side).queryByRole('button', { name: '帰り道' }),
    ).toBeNull();
    // アプリの設定 sits apart from the views.
    const views = c.getByRole('navigation', { name: 'ビュー' });
    await expect(
      within(views).queryByRole('button', { name: 'アプリの設定' }),
    ).toBeNull();
    await userEvent.click(c.getByRole('button', { name: 'アプリの設定' }));
    await expect(args.onOpenSettings).toHaveBeenCalled();
  },
};

export const NothingSet: Story = {
  render: (args) => (
    <WorkspaceFrame
      title="無題の曲"
      transport={{}}
      place="このパソコンだけに保存"
      view="score"
      onView={() => undefined}
      inboxCount={0}
      side={
        <ProjectSideView
          songs={[entry('s1', '無題の曲')]}
          currentId="s1"
          order="modified"
          onOpen={args.onOpen}
          onExpand={() => undefined}
        />
      }
    >
      <main style={{ padding: 24 }}>
        <h1 style={{ marginTop: 0 }}>譜面のビュー</h1>
      </main>
    </WorkspaceFrame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('transport-tempo')).toHaveTextContent('♩—');
    await expect(c.getByTestId('transport-key')).toHaveTextContent('Key —');
  },
};

/** The transport on the engine (D5-1b): play, a loop of bars, the click. */
export const Transport: Story = {
  args: { engine: createFakeAudioEngine() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：停止中（譜面のみ）',
    );
    await userEvent.click(c.getByRole('button', { name: '再生' }));
    await expect(await c.findByRole('button', { name: '停止' })).toBeVisible();
    await userEvent.click(c.getByRole('button', { name: 'ループ' }));
    await expect(await c.findByLabelText('ループの最後の小節')).toHaveValue(4);
    await userEvent.click(c.getByRole('button', { name: 'クリック' }));
    await expect(
      await c.findByRole('button', { name: 'クリック', pressed: true }),
    ).toBeVisible();
    await expect(c.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：動作中（別プロセス） · 48 kHz · WASAPI 共有',
    );
  },
};
