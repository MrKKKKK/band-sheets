import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createFakePlugins, SAMPLE_FILES } from '../../lib/plugins/fakePlugins';
import { PluginSettingsPage } from './PluginSettingsPage';

describe('PluginSettingsPage', () => {
  it('searches by itself on a device that never searched', async () => {
    const plugins = createFakePlugins({
      files: SAMPLE_FILES,
      scannedAt: null,
      manual: true,
    });
    render(<PluginSettingsPage plugins={plugins} />);
    expect(
      await screen.findByText('探しています（0 / 4）'),
    ).toBeInTheDocument();
    expect(plugins.scans).toBe(1);
    expect(screen.getByRole('button', { name: 'もう一度探す' })).toBeDisabled();
    act(() => plugins.finishScan());
    await waitFor(
      () =>
        expect(screen.getByTestId('plugins-live')).toHaveTextContent(
          '探し終わりました。見つかったプラグイン 4',
        ),
      { timeout: 2000 },
    );
    expect(screen.getByText('見つかったプラグイン 4')).toBeInTheDocument();
    expect(plugins.scans).toBe(1);
  });

  it('does not search again by itself once it has', async () => {
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    render(<PluginSettingsPage plugins={plugins} />);
    expect(await screen.findByTestId('plugins-table')).toBeInTheDocument();
    expect(plugins.scans).toBe(0);
  });

  it('says a search that ended before its answer came', async () => {
    const user = userEvent.setup();
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    render(<PluginSettingsPage plugins={plugins} />);
    await screen.findByTestId('plugins-table');
    await user.click(screen.getByRole('button', { name: 'もう一度探す' }));
    await waitFor(() =>
      expect(screen.getByTestId('plugins-live')).toHaveTextContent(
        '探し終わりました。見つかったプラグイン 4',
      ),
    );
    expect(plugins.scans).toBe(1);
  });

  it('keeps every other button waiting while a file is tried again', async () => {
    const user = userEvent.setup();
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    let finish = () => {};
    const retry = plugins.retry;
    plugins.retry = (path) =>
      new Promise((resolve) => {
        finish = () => void retry(path).then(resolve);
      });
    render(<PluginSettingsPage plugins={plugins} />);
    const table = await screen.findByTestId('plugins-table');
    await user.click(
      within(table).getByRole('button', { name: '「OldComp」をもう一度試す' }),
    );
    expect(screen.getByRole('button', { name: 'もう一度探す' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'VST3 の探す場所を足す' }),
    ).toBeDisabled();
    expect(
      within(table).getByRole('button', { name: '「OldComp」をもう一度試す' }),
    ).toHaveTextContent('試しています…');
    act(() => finish());
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'もう一度探す' }),
      ).toBeEnabled(),
    );
  });

  it('shows the details of a plugin and retries a file that failed', async () => {
    const user = userEvent.setup();
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    render(<PluginSettingsPage plugins={plugins} />);
    const table = await screen.findByTestId('plugins-table');
    const details = within(table).getByRole('button', {
      name: '「Surge XT」の詳細',
    });
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(within(table).getByText('Surge Synth Team')).toBeInTheDocument();
    expect(
      within(table).getByText('org.surge-synth-team.surge-xt'),
    ).toBeInTheDocument();

    expect(
      within(table).getByText('10 秒たっても読み込みが終わりませんでした'),
    ).toBeInTheDocument();
    plugins.nextRetry = {
      ...SAMPLE_FILES[2],
      state: 'ok',
      plugins: [
        {
          format: 'vst3',
          id: 'C0',
          name: 'OldComp',
          vendor: 'Old',
          kind: 'effect',
        },
      ],
    } as (typeof SAMPLE_FILES)[number];
    await user.click(
      within(table).getByRole('button', { name: '「OldComp」をもう一度試す' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('plugins-live')).toHaveTextContent(
        '「OldComp」: 使える',
      ),
    );
    expect(
      within(table).getByRole('button', { name: '「OldComp」の詳細' }),
    ).toBeInTheDocument();
  });

  it('filters by name', async () => {
    const user = userEvent.setup();
    render(
      <PluginSettingsPage
        plugins={createFakePlugins({ files: SAMPLE_FILES })}
      />,
    );
    const table = await screen.findByTestId('plugins-table');
    await user.type(
      screen.getByRole('searchbox', { name: 'プラグインを絞る' }),
      'surge',
    );
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(
      screen.getByText('「surgezzz」に合うプラグインはありません'),
    ).toBeInTheDocument();
  });

  it('adds a folder and takes it off; the standard ones stay', async () => {
    const user = userEvent.setup();
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    render(<PluginSettingsPage plugins={plugins} />);
    await screen.findByTestId('plugins-table');
    expect(
      screen.queryByRole('button', { name: /を探す場所から外す/ }),
    ).not.toBeInTheDocument();
    plugins.nextPick = 'D:\\Plugins\\VST3';
    await user.click(
      screen.getByRole('button', { name: 'VST3 の探す場所を足す' }),
    );
    expect(await screen.findByText('D:\\Plugins\\VST3')).toBeInTheDocument();
    expect(screen.getByTestId('plugins-live')).toHaveTextContent(
      '探す場所を足しました',
    );
    await user.click(
      screen.getByRole('button', {
        name: 'D:\\Plugins\\VST3 を探す場所から外す',
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText('D:\\Plugins\\VST3')).not.toBeInTheDocument(),
    );
    expect(
      screen.getByText('C:\\Program Files\\Common Files\\VST3'),
    ).toBeInTheDocument();
  });

  it('says when nothing was found and when the folders could not be read', async () => {
    render(
      <PluginSettingsPage
        plugins={createFakePlugins({
          files: [],
          error: 'フォルダを調べ終わりませんでした',
        })}
      />,
    );
    expect(await screen.findByTestId('plugins-none')).toHaveTextContent(
      'プラグインは見つかりませんでした',
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'フォルダを調べ終わりませんでした',
    );
  });
});
