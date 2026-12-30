/** What the export's screen says (#328): notices, results and faults. */
import type { MessageKey, Translate } from '../i18n/i18n';
import {
  formatClock,
  formatDurationJa,
  formatFileSize,
} from '../import/format';
import { partLabel } from '../engine/session';
import type { MixStrip } from '../engine/mixView';
import {
  findInsert,
  type ExportClip,
  type ExportSong,
  type SilentStrip,
} from './exportSong';
import type { InsertEditor } from '../engine/engine';
import {
  clippedStems,
  setSongLevel,
  lowerBy,
  lowerStemBy,
  shortBy,
  type ExportFailure,
  type ExportFormat,
  type ExportInsert,
  type ExportInsertState,
  type ExportResult,
  type ExportSetSong,
  type ExportView,
  type ExportStem,
  type ExportStemsResult,
} from './songExport';

/** 「−13.8」, 「+2.4」 (a real minus); 「—」 for silence. */
export function signedDb(v: number | null): string {
  if (v === null) return '—';
  const text = v.toFixed(1);
  if (Number(text) === 0) return '0.0';
  return text.startsWith('-') ? `−${text.slice(1)}` : `+${text}`;
}

export const rateLabel = (rate: number) => `${rate / 1000} kHz`;

export function bitsLabel(bits: number, t: Translate): string {
  return bits === 32
    ? t('export.bits.float')
    : t('export.bits.int', { bits: String(bits) });
}

/** 「WAV」, 「AAC（.m4a）」. */
export const formatLabel = (format: ExportFormat, t: Translate) =>
  t(FORMAT_LABEL[format]);

const FORMAT_LABEL = {
  wav: 'export.format.wav',
  flac: 'export.format.flac',
  mp3: 'export.format.mp3',
  aac: 'export.format.aac',
} as const;

/** `C:\…\夜の坂道.wav` → 「夜の坂道.wav」. */
export const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;

export function stripName(
  strip: MixStrip,
  from: ExportSong,
  t: Translate,
): string {
  if (strip.kind === 'master') return t('mix.master');
  const part =
    strip.kind === 'part'
      ? from.engine.parts.find((p) => p.id === strip.id)
      : undefined;
  return part ? partLabel(part, t) : strip.name;
}

export function silentLine(
  silent: { strips: readonly SilentStrip[]; master: boolean },
  from: ExportSong,
  t: Translate,
): string {
  const names = silent.strips.map(({ strip, why }) =>
    t(why === 'mute' ? 'export.warn.muted' : 'export.warn.soloed', {
      name: stripName(strip, from, t),
    }),
  );
  if (silent.master)
    names.unshift(t('export.warn.muted', { name: t('mix.master') }));
  return t('export.warn.silent.note', {
    names: names.join(t('export.warn.join')),
  });
}

/** 「Master の「OldComp」」. */
function insertName(
  who: InsertEditor,
  from: ExportSong | null,
  t: Translate,
): string {
  const found = from && findInsert(from, who);
  return found
    ? t('export.warn.insertOf', {
        name: stripName(found.strip, from, t),
        plugin: found.plugin,
      })
    : t('export.warn.insertGone', { id: who.insert });
}

/** One sentence a state, naming its plugins. */
export function insertLines(
  inserts: readonly ExportInsert[],
  from: ExportSong | null,
  t: Translate,
): string {
  const line = (state: ExportInsertState, key: Parameters<Translate>[0]) => {
    const names = inserts
      .filter((i) => i.state === state)
      .map((i) => insertName(i, from, t));
    return names.length > 0
      ? [t(key, { names: names.join(t('export.warn.join')) })]
      : [];
  };
  return [
    ...line('missing', 'export.warn.missing'),
    ...line('stopped', 'export.warn.stopped'),
    ...line('failed', 'export.warn.failed'),
    ...line('waiting', 'export.warn.state'),
  ].join('');
}

export function clipNames(clips: readonly ExportClip[], t: Translate): string {
  return clips
    .map((c) =>
      t(
        c.first === c.last ? 'export.warn.clipAtBar' : 'export.warn.clipAtBars',
        {
          track: c.track,
          clip: c.id,
          first: String(c.first),
          last: String(c.last),
        },
      ),
    )
    .join(t('export.warn.join'));
}

/** The inserts passed by in a file, also those that stopped meanwhile. */
export function passedBy(
  noted: readonly ExportInsert[],
  result: Pick<ExportResult, 'inserts'> | null,
): ExportInsert[] {
  const out = [...noted];
  for (const [project, chains] of Object.entries(result?.inserts ?? {})) {
    for (const [key, inserts] of Object.entries(chains)) {
      const colon = key.indexOf(':');
      const kind = colon < 0 ? key : key.slice(0, colon);
      const id = colon < 0 ? undefined : key.slice(colon + 1);
      for (const [insert, state] of Object.entries(inserts)) {
        if (
          out.some(
            (i) =>
              i.kind === kind &&
              (i.id ?? undefined) === id &&
              i.insert === insert,
          )
        )
          continue;
        out.push({
          project,
          kind: kind as ExportInsert['kind'],
          ...(id === undefined ? {} : { id }),
          insert,
          state: state === 'stopped' ? 'stopped' : 'failed',
        });
      }
    }
  }
  return out;
}

export function contentLine(result: ExportResult, t: Translate): string {
  return [
    formatLabel(result.format, t),
    result.bits === null
      ? t('export.kbps.value', { kbps: String(result.kbps) })
      : bitsLabel(result.bits, t),
    rateLabel(result.rate),
    t('export.stereo'),
    formatClock(result.frames / result.rate),
    formatFileSize(result.size),
  ].join(' · ');
}

/** A stem's or a setlist's song's file, without its extension: 「01 ドラム」. */
export const stemName = (number: number, name: string) =>
  `${String(number).padStart(2, '0')} ${name}`;

export function stemsLine(result: ExportStemsResult, t: Translate): string {
  return t('export.stems.content', {
    count: String(result.stems.length),
    format: [
      formatLabel(result.format, t),
      ...(result.bits === null ? [] : [bitsLabel(result.bits, t)]),
      rateLabel(result.rate),
    ].join(' '),
    time: formatClock(result.frames / result.rate),
    size: formatFileSize(result.size),
  });
}

/** The strong notice about stems that were cut off; null = none was. */
export function clippedStemLines(
  result: ExportStemsResult,
  from: ExportSong | null,
  t: Translate,
): { title: string; what: string; help: string } | null {
  const stems = clippedStems(result);
  if (stems.length === 0) return null;
  const join = t('export.warn.join');
  const name = (stem: ExportStem) => {
    const strip = [
      ...(from?.strips.strips ?? []),
      ...(from?.strips.returns ?? []),
    ].find((s) => s.kind === stem.kind && s.id === stem.id);
    return strip && from
      ? stripName(strip, from, t)
      : stem.file.replace(/^\d+ /, '').replace(/\.[^.]*$/, '');
  };
  const each = (key: MessageKey, db: (stem: ExportStem) => string) =>
    stems.map((s) => t(key, { name: name(s), db: db(s) })).join(join);
  return {
    title: t('export.stems.clipped.title', {
      count: String(stems.length),
      names: stems.map(name).join(join),
    }),
    what: t('export.stems.clipped.what', {
      bits: result.bits === null ? '' : bitsLabel(result.bits, t),
      peaks: each('export.stems.clipped.peak', (s) => signedDb(s.samplePeak)),
    }),
    help: t('export.stems.clipped.help', {
      faders: each('export.stems.clipped.fader', (s) =>
        lowerStemBy(s).toFixed(1),
      ),
    }),
  };
}

/** The strong notice's lines: samples were cut off. */
export function clippedLines(
  result: ExportResult,
  t: Translate,
): { what: string; help: string } {
  return {
    what: t(
      result.overs > 1 ? 'export.clipped.places' : 'export.clipped.place',
      {
        count: String(result.overs),
        at: formatClock((result.firstOver ?? 0) / result.rate),
        format:
          result.bits === null
            ? result.format.toUpperCase()
            : bitsLabel(result.bits, t),
        peak: signedDb(result.samplePeak),
      },
    ),
    help: t('export.clipped.help', { db: lowerBy(result).toFixed(1) }),
  };
}

export function riskyLines(
  result: ExportResult,
  t: Translate,
): { what: string; help: string } {
  return {
    what: t(
      result.overs > 0
        ? 'export.risky.float'
        : result.bits === null
          ? 'export.risky.lossy'
          : 'export.risky.peak',
      {
        peak: signedDb(result.truePeak),
        format: result.format.toUpperCase(),
      },
    ),
    help: t('export.risky.help', { db: lowerBy(result).toFixed(1) }),
  };
}

/** 「−14」, 「−13.5」. */
export const lufsText = (lufs: number) =>
  String(Math.round(lufs * 10) / 10).replace('-', '−');

/** What the target loudness did; null = none was asked for. */
export function alignedLine(result: ExportResult, t: Translate): string | null {
  if (result.lufs === null) return null;
  if (result.gain === null) return t('export.level.silent');
  return t(shortBy(result) > 0 ? 'export.level.partly' : 'export.level.met', {
    lufs: lufsText(result.lufs),
    gain: signedDb(result.gain),
  });
}

/** Quieter than its target: the peaks were in the way. */
export function shortLines(
  result: ExportResult,
  t: Translate,
): { what: string; help: string } {
  return {
    what: t('export.short.what', {
      lufs: lufsText(result.lufs ?? 0),
      short: shortBy(result).toFixed(1),
    }),
    help: t('export.short.help'),
  };
}

/** What went wrong, and what to do. */
export function failureLines(
  failure: ExportFailure,
  /** Seconds of the song it had come to; null = it was being prepared. */
  at: number | null,
  from: ExportSong | null,
  t: Translate,
): { what: string; help: string; plugin?: string } {
  switch (failure.reason) {
    case 'plugin': {
      const who = failure.insert;
      const found = who && from ? findInsert(from, who) : null;
      const plugin = found?.plugin ?? who?.insert ?? '';
      const channel = found && from ? stripName(found.strip, from, t) : '';
      const name = channel
        ? t('export.fail.pluginOn', { plugin, channel })
        : t('export.fail.pluginName', { plugin });
      return {
        what:
          at === null
            ? t('export.fail.plugin', { name })
            : t('export.fail.pluginAt', { name, at: formatClock(at) }),
        help: t('export.fail.plugin.help', { plugin }),
        plugin,
      };
    }
    case 'engine':
      return {
        what: t('export.fail.engine'),
        help: t('export.fail.engine.help'),
      };
    case 'full':
      return {
        what: failure.short
          ? t('export.fail.fullBy', {
              size: `${Math.max(1, Math.ceil(failure.short / 1e6))} MB`,
            })
          : t('export.fail.full'),
        help: t('export.fail.full.help'),
      };
    case 'cannotWrite':
      return {
        what: t('export.fail.cannotWrite'),
        help: t('export.fail.cannotWrite.help'),
      };
    case 'empty':
      return {
        what: t('export.fail.empty'),
        help: t('export.fail.empty.help'),
      };
    case 'tooLong':
      return {
        what: t('export.fail.tooLong'),
        help: t('export.fail.tooLong.help'),
      };
    case 'noEncoder':
      return {
        what: t('export.fail.noEncoder'),
        help: t('export.fail.noEncoder.help'),
      };
    default:
      return {
        what: t('export.fail.other', { message: failure.message }),
        help: t('export.fail.other.help'),
      };
  }
}

/** 「曲B（録音なし）」. */
export const setSongName = (
  song: Pick<ExportSetSong, 'title' | 'played'>,
  t: Translate,
) =>
  song.played === 'same'
    ? song.title
    : t(
        song.played === 'silent'
          ? 'export.set.played.silent'
          : 'export.set.played.original',
        { title: song.title },
      );

const count = (songs: readonly ExportSetSong[], level: string) =>
  songs.filter((s) => setSongLevel(s) === level).length;

/** 「6 曲を書き出しました（1 分 12 秒） · 1 曲は失敗」. */
export function setDoneLine(view: ExportView, t: Translate): string {
  const songs = view.songs.filter((s) => !s.kept);
  const done = songs.filter((s) => s.state === 'done').length;
  const also = (n: number, key: MessageKey) =>
    n > 0 ? [t(key, { count: String(n) })] : [];
  return [
    done > 0
      ? t('export.set.done', {
          count: String(done),
          time: formatDurationJa(view.elapsedMs / 1000),
        })
      : t('export.set.done.none'),
    ...also(count(songs, 'clipped'), 'export.set.done.clipped'),
    ...also(count(songs, 'risky'), 'export.set.done.risky'),
    ...also(count(songs, 'short'), 'export.set.done.short'),
    ...(done > 0 ? also(count(songs, 'failed'), 'export.set.done.failed') : []),
  ].join(' · ');
}

/** 「WAV 24 bit 48 kHz · 6 曲 · 合計 29:42 · 513 MB」; '' for none. */
export function setContentLine(view: ExportView, t: Translate): string {
  const results = view.songs.flatMap((s) => (s.result ? [s.result] : []));
  if (results.length === 0) return '';
  const [one] = results;
  const sum = (of: (r: ExportResult) => number) =>
    results.reduce((n, r) => n + of(r), 0);
  return t('export.set.content', {
    format: [
      formatLabel(one.format, t),
      one.bits === null
        ? t('export.kbps.value', { kbps: String(one.kbps) })
        : bitsLabel(one.bits, t),
      rateLabel(one.rate),
    ].join(' '),
    count: String(results.length),
    time: formatClock(sum((r) => r.frames / r.rate)),
    size: formatFileSize(sum((r) => r.size)),
  });
}

/** What the result's last column says of a song. */
export function setSongLine(
  song: ExportSetSong,
  from: ExportSong | null,
  t: Translate,
): { mark: string; text: string } {
  const level = setSongLevel(song);
  if (level === 'failed' || !song.result)
    return {
      mark: '×',
      text: song.failure
        ? failureLines(song.failure, song.at, from, t).what
        : '',
    };
  const { result } = song;
  const db = lowerBy(result).toFixed(1);
  const passed = passedBy(song.notes.inserts, result).length;
  const silent = song.notes.clips.length;
  const without = [
    ...(silent > 0
      ? [t('export.set.without.clips', { count: String(silent) })]
      : []),
    ...(passed > 0
      ? [t('export.set.without.inserts', { count: String(passed) })]
      : []),
  ].join('');
  if (level === 'clipped')
    return {
      mark: '!',
      text:
        t('export.set.clipped', { peak: signedDb(result.samplePeak), db }) +
        without,
    };
  if (level === 'risky')
    return { mark: '!', text: t('export.set.risky', { db }) + without };
  if (level === 'short')
    return {
      mark: '△',
      text:
        t('export.set.short', { short: shortBy(result).toFixed(1) }) + without,
    };
  return { mark: '✓', text: without };
}
