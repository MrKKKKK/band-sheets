import { describe, expect, it, vi } from 'vitest';
import { SAMPLE_FILES } from './fakePlugins';
import {
  desktopPlugins,
  failedReason,
  fileLabel,
  filterRows,
  pluginRows,
  type PluginFile,
} from './plugins';

describe('pluginRows', () => {
  it('lists each plugin of a file, and one line for a file with none, by name', () => {
    const rows = pluginRows(SAMPLE_FILES);
    expect(rows.map((r) => [r.name, r.format, r.kind, r.state])).toEqual([
      ['OldComp', 'vst3', null, 'failed'],
      ['Something.dll', 'vst2', null, 'vst2'],
      ['Surge XT', 'clap', 'instrument', 'usable'],
      ['SYNCROOM VST', 'vst3', 'effect', 'usable'],
    ]);
  });

  it('gives a file holding several plugins a line each, and an empty file one', () => {
    const shell: PluginFile = {
      path: 'C:\\x\\Pack.clap',
      format: 'clap',
      modified: 0,
      size: 0,
      state: 'ok',
      plugins: [
        { format: 'clap', id: 'b', name: 'B', vendor: '', kind: 'effect' },
        { format: 'clap', id: 'a', name: 'A', vendor: '', kind: 'other' },
      ],
    };
    const empty: PluginFile = {
      ...shell,
      path: 'C:\\x\\None.clap',
      plugins: [],
    };
    const rows = pluginRows([shell, empty]);
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      ['A', 'usable'],
      ['B', 'usable'],
      ['None', 'empty'],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });
});

describe('filterRows', () => {
  const rows = pluginRows(SAMPLE_FILES);
  it('matches the name or the vendor, width and case folded', () => {
    expect(filterRows(rows, 'ｓｕｒｇｅ').map((r) => r.name)).toEqual([
      'Surge XT',
    ]);
    expect(filterRows(rows, 'yamaha').map((r) => r.name)).toEqual([
      'SYNCROOM VST',
    ]);
    expect(filterRows(rows, '  ')).toHaveLength(rows.length);
  });
});

describe('fileLabel', () => {
  it('drops the folder and a plugin extension', () => {
    expect(fileLabel('C:\\VST3\\Comp.vst3')).toBe('Comp');
    expect(fileLabel('C:/CLAP/Synth.CLAP')).toBe('Synth');
    expect(fileLabel('D:\\VST\\Old.dll', true)).toBe('Old.dll');
  });
});

describe('failedReason', () => {
  it('names why a file failed', () => {
    const base = SAMPLE_FILES[2];
    expect(failedReason(base)).toEqual({
      key: 'plugins.reason.timeout',
      detail: '',
    });
    expect(
      failedReason({
        ...base,
        state: 'failed',
        reason: 'crash',
        detail: '0xC0000005',
      }),
    ).toEqual({ key: 'plugins.reason.crash', detail: '0xC0000005' });
    expect(
      failedReason({
        ...base,
        state: 'failed',
        reason: 'error',
        detail: 'no entry',
      }),
    ).toEqual({ key: 'plugins.reason.error', detail: 'no entry' });
    expect(failedReason(SAMPLE_FILES[0])).toBeNull();
  });
});

describe('desktopPlugins', () => {
  it('calls the plugins_* commands', async () => {
    const invoke = vi.fn(async () => ({}));
    const commands = desktopPlugins(invoke);
    await commands.status();
    await commands.scan();
    await commands.retry('C:\\a.clap');
    await commands.addPath('vst3');
    await commands.removePath('clap', 'D:\\x');
    expect(invoke.mock.calls).toEqual([
      ['plugins_status'],
      ['plugins_scan', {}],
      ['plugins_retry', { path: 'C:\\a.clap' }],
      ['plugins_add_path', { format: 'vst3' }],
      ['plugins_remove_path', { format: 'clap', path: 'D:\\x' }],
    ]);
  });
});
