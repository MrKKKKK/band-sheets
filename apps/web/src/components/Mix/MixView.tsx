/**
 * The workspace's MIX view (D7-1, #259; docs/mix-design.md §1, canvas
 * 「ICE デスクトップUI案」 › Mix): the song's channels as strips.
 *
 * - One strip per audio track, then per part of the score, then the returns
 *   and the master. Each has its colour, name, the inserts' place (D7-3),
 *   a knob per return (its send), the pan, the fader with the channel's
 *   meter, the fader's dB, and M / S (S not on returns and the master).
 * - M / S are this device's and the arrange view's (one state: pressed in
 *   either view, shown in both). The returns' and the master's M are the
 *   MIX view's own.
 * - Faders, pans and knobs go to the engine while they move and are written
 *   when let go, as one edit of the strip's `{x_mix:}` line (a new line when
 *   it has none). Nothing is written while a take is being recorded.
 * - Right: the chosen strip's channel (its values; inserts come with D7-3).
 *
 * Drawn from the editor's text at once (`useArrangeSong`), like the
 * arrange view.
 */
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import { useArrangeSong, type ArrangeSong } from '../../hooks/useArrangeSong';
import { partKey, trackKey, type RowKey } from '../../lib/arrange';
import { meterPercent, type EngineMeters } from '../../lib/engine/engine';
import {
  MAX_CHANNEL_DB,
  SILENT_DB,
  type EngineChannel,
} from '../../lib/engine/mix';
import {
  SEND_MAX_DB,
  addMixLine,
  faderDb,
  faderLabel,
  faderPosition,
  maxDbOf,
  mixModel,
  own,
  panLabel,
  sendOff,
  stripLine,
  valuesOf,
  type MixStrip,
  type StripValues,
} from '../../lib/engine/mixView';
import { partLabel, type PartMutes } from '../../lib/engine/session';
import type { SongTextSource } from '../../lib/engine/songText';
import { replaceLines } from '../../lib/timeline';
import type { MessageKey } from '../../lib/i18n/i18n';
import { MixControl } from './MixControl';
import styles from './MixView.module.css';

export type MixViewProps = {
  /** The open song's text; the strips' lines go back through `edit`. */
  songText: SongTextSource | null;
  /** The engine's latest meters (none = no engine, or not yet). */
  meters: EngineMeters | null;
  /** The engine project the song plays in (its meters). */
  project: string;
  /** A take is being recorded: nothing is written. */
  recording: boolean;
  /** Sends a value being moved to the engine (`useWorkspaceEngine.preview`). */
  onPreview(target: EngineChannel | { kind: 'master'; gain: number }): void;
  mutes: PartMutes;
  onMutes(next: PartMutes): void;
  trackMutes: PartMutes;
  onTrackMutes(next: PartMutes): void;
  solo: readonly RowKey[];
  onSolo(next: readonly RowKey[]): void;
  returnMutes: PartMutes;
  onReturnMutes(next: PartMutes): void;
  masterMute: boolean;
  onMasterMute(on: boolean): void;
  /** The chosen strip's key (the frame keeps it: the arrange view opens one). */
  selected: string | null;
  onSelect(key: string | null): void;
  /** A setlist is open: it has no mix. */
  isSet?: boolean;
};

export function MixView(props: MixViewProps) {
  const t = useT();
  const read = useArrangeSong(props.isSet ? null : props.songText);
  if (props.isSet || !read) {
    return (
      <section
        className={styles.mix}
        aria-label={t('workspace.view.mix')}
        data-testid="mix"
      >
        <p className={styles.empty}>
          {t(props.isSet ? 'mix.setlist' : 'arrange.loading')}
        </p>
      </section>
    );
  }
  return <Mix {...props} read={read} />;
}

const TONE_CLASS: Record<MixStrip['tone'], string> = {
  audio: 'audio',
  drums: 'drums',
  bass: 'bass',
  chords: 'chords',
  lead: 'lead',
  return: 'grey',
  master: 'grey',
};

const KIND_LABEL: Record<MixStrip['kind'], MessageKey> = {
  track: 'mix.kind.track',
  part: 'mix.kind.part',
  return: 'mix.kind.return',
  master: 'mix.kind.master',
};

function Mix({
  read,
  songText,
  meters,
  project,
  recording,
  onPreview,
  mutes,
  onMutes,
  trackMutes,
  onTrackMutes,
  solo,
  onSolo,
  returnMutes,
  onReturnMutes,
  masterMute,
  onMasterMute,
  selected,
  onSelect,
}: MixViewProps & { read: ArrangeSong }) {
  const t = useT();
  const [said, setSaid] = useState('');
  const say = (message: string) =>
    setSaid((prev) => (prev === message ? `${message}\u00a0` : message));
  const model = mixModel(read.song, read.engine);
  const parts = new Map(read.engine.parts.map((p) => [p.id, p]));
  const nameOf = (s: MixStrip) =>
    s.kind === 'master'
      ? t('mix.master')
      : s.kind === 'part'
        ? partLabel(parts.get(s.id)!, t)
        : s.name;
  const all = [...model.strips, ...model.returns, model.master];
  const chosen = all.find((s) => s.key === selected) ?? null;
  const channelMeters = meters?.channels?.[project];

  /**
   * The engine's channel for a strip at `v` (not the master), at most +12
   * dB as the engine takes it (a line may say more), like `engineMix`.
   */
  const engineChannel = (s: MixStrip, v: StripValues): EngineChannel => ({
    kind: s.kind as EngineChannel['kind'],
    id: s.id,
    gain: Math.min(MAX_CHANNEL_DB, v.gain),
    pan: v.pan,
    sends:
      s.kind === 'return'
        ? {}
        : Object.fromEntries(
            Object.entries(v.sends)
              .filter(([, db]) => !sendOff(db))
              .map(([id, db]) => [id, Math.min(MAX_CHANNEL_DB, db)]),
          ),
  });
  const preview = (s: MixStrip, v: StripValues) =>
    onPreview(
      s.kind === 'master'
        ? { kind: 'master', gain: v.gain }
        : engineChannel(s, v),
    );
  /**
   * Writes `v` into the strip's line (one edit); true when the text took
   * it. When nothing changes, the engine gets the text's values back.
   */
  const write = (s: MixStrip, v: StripValues, message: string): boolean => {
    const line = stripLine(s, v);
    if (line === undefined) {
      preview(s, valuesOf(s));
      return false;
    }
    if (!songText || recording) {
      preview(s, valuesOf(s));
      say(t(recording ? 'arrange.edit.recording' : 'arrange.edit.failed'));
      return false;
    }
    let ok = false;
    const taken = songText.edit((text) => {
      const next = s.mix
        ? replaceLines(text, [[s.mix.line, line]])
        : addMixLine(text, read.song.timeline, line);
      ok = next !== null;
      return next ?? text;
    });
    if (!taken || !ok) {
      preview(s, valuesOf(s));
      say(t('arrange.edit.failed'));
      return false;
    }
    say(message);
    return true;
  };

  const rowKeyOf = (s: MixStrip): RowKey | null =>
    s.kind === 'track'
      ? trackKey(s.id)
      : s.kind === 'part'
        ? partKey(s.id)
        : null;
  const mutedOf = (s: MixStrip): boolean =>
    s.kind === 'track'
      ? Boolean(own(trackMutes, s.id))
      : s.kind === 'part'
        ? Boolean(own(mutes, s.id))
        : s.kind === 'return'
          ? Boolean(own(returnMutes, s.id))
          : masterMute;
  const toggleMute = (s: MixStrip) => {
    const on = !mutedOf(s);
    if (s.kind === 'track') onTrackMutes({ ...trackMutes, [s.id]: on });
    else if (s.kind === 'part') onMutes({ ...mutes, [s.id]: on });
    else if (s.kind === 'return') onReturnMutes({ ...returnMutes, [s.id]: on });
    else onMasterMute(on);
  };
  const toggleSolo = (key: RowKey) =>
    onSolo(solo.includes(key) ? solo.filter((k) => k !== key) : [...solo, key]);
  const peakOf = (s: MixStrip): [number, number] => {
    if (s.kind === 'master') return meters?.projects?.[project] ?? [0, 0];
    const group = channelMeters?.[s.kind];
    return (group && own(group, s.id)) ?? [0, 0];
  };

  const strip = (s: MixStrip) => {
    const name = nameOf(s);
    const max = maxDbOf(s.kind);
    const rowKey = rowKeyOf(s);
    const [l, r] = peakOf(s);
    const isChosen = s.key === selected;
    return (
      <div
        key={s.key}
        className={`${styles.strip} ${styles[TONE_CLASS[s.tone]] ?? ''} ${
          isChosen ? styles.chosen : ''
        } ${s.kind === 'master' ? styles.masterStrip : ''}`}
        role="group"
        aria-label={name}
        data-testid={`strip-${s.key}`}
      >
        <div className={styles.color} aria-hidden="true" />
        <button
          type="button"
          className={styles.name}
          aria-pressed={isChosen}
          title={name}
          onClick={() => onSelect(isChosen ? null : s.key)}
        >
          {name}
        </button>
        <div className={styles.inserts}>
          <button
            type="button"
            className={styles.addInsert}
            disabled
            aria-label={t('mix.insert.add', { name })}
            title={t('mix.insert.later')}
          >
            ＋
          </button>
        </div>
        <div className={styles.sends}>
          {s.kind === 'track' || s.kind === 'part'
            ? model.returns.map((ret) => {
                const db = own(s.sends, ret.id) ?? SILENT_DB;
                const retName = nameOf(ret);
                const set = (v: number) => ({
                  ...valuesOf(s),
                  sends: { ...s.sends, [ret.id]: v },
                });
                return (
                  <MixControl
                    key={ret.id}
                    label={t('mix.send', { name, ret: retName })}
                    value={db}
                    min={SILENT_DB}
                    max={SEND_MAX_DB}
                    toPos={(v) => faderPosition(v, SEND_MAX_DB)}
                    fromPos={(p) => faderDb(p, SEND_MAX_DB)}
                    valueText={(v) =>
                      sendOff(v)
                        ? t('mix.send.off')
                        : t('mix.db', { db: faderLabel(v) })
                    }
                    step={0.5}
                    bigStep={3}
                    defaultValue={SILENT_DB}
                    orientation="knob"
                    className={styles.knob}
                    testId={`send-${s.key}-${ret.id}`}
                    onPreview={(v) => preview(s, set(v))}
                    onCommit={(v) =>
                      write(
                        s,
                        set(v),
                        sendOff(v)
                          ? t('mix.said.sendOff', { name, ret: retName })
                          : t('mix.said.send', {
                              name,
                              ret: retName,
                              db: faderLabel(v),
                            }),
                      )
                    }
                  >
                    {(pos) => (
                      <>
                        <span
                          className={styles.dial}
                          style={{
                            ['--turn' as string]: `${pos * 270 - 135}deg`,
                          }}
                          data-on={pos > 0 || undefined}
                          aria-hidden="true"
                        />
                        <span className={styles.knobName} aria-hidden="true">
                          {retName}
                        </span>
                      </>
                    )}
                  </MixControl>
                );
              })
            : null}
        </div>
        {s.kind !== 'master' ? (
          <MixControl
            label={t('mix.pan', { name })}
            value={s.pan}
            min={-1}
            max={1}
            toPos={(v) => (v + 1) / 2}
            fromPos={(p) => Math.round((p * 2 - 1) * 100) / 100}
            valueText={(v) => panLabel(v)}
            step={0.05}
            bigStep={0.2}
            defaultValue={0}
            orientation="horizontal"
            className={styles.pan}
            testId={`pan-${s.key}`}
            onPreview={(v) => preview(s, { ...valuesOf(s), pan: v })}
            onCommit={(v) =>
              write(
                s,
                { ...valuesOf(s), pan: v },
                t('mix.said.pan', { name, pan: panLabel(v) }),
              )
            }
          >
            {(pos) => (
              <>
                <span className={styles.panTrack} aria-hidden="true">
                  <span
                    className={styles.panMark}
                    style={{ left: `${pos * 100}%` }}
                  />
                </span>
                <span className={styles.panText} aria-hidden="true">
                  {t('mix.panShort', { pan: panLabel(pos * 2 - 1) })}
                </span>
              </>
            )}
          </MixControl>
        ) : (
          <div className={styles.panSpace} />
        )}
        <div className={styles.faderRow}>
          <MixControl
            label={t('mix.fader', { name })}
            value={s.gain}
            min={SILENT_DB}
            max={max}
            toPos={(v) => faderPosition(v, max)}
            fromPos={(p) => faderDb(p, max)}
            valueText={(v) => t('mix.db', { db: faderLabel(v) })}
            step={0.5}
            bigStep={3}
            defaultValue={0}
            orientation="vertical"
            className={styles.fader}
            testId={`fader-${s.key}`}
            onPreview={(v) => preview(s, { ...valuesOf(s), gain: v })}
            onCommit={(v) =>
              write(
                s,
                { ...valuesOf(s), gain: v },
                t('mix.said.fader', { name, db: faderLabel(v) }),
              )
            }
          >
            {(pos) => (
              <>
                <span className={styles.faderTrack} aria-hidden="true" />
                <span
                  className={styles.cap}
                  style={{ bottom: `${14 + pos * 180}px` }}
                  aria-hidden="true"
                />
                <span className={styles.faderValue} aria-hidden="true">
                  {faderLabel(faderDb(pos, max))}
                </span>
              </>
            )}
          </MixControl>
          <div className={styles.meter} aria-hidden="true">
            {[l, r].map((peak, i) => (
              <span key={i} className={styles.meterBar}>
                <span
                  className={styles.meterFill}
                  style={{ height: `${meterPercent(peak)}%` }}
                />
              </span>
            ))}
          </div>
        </div>
        <div className={styles.ms}>
          <button
            type="button"
            className={styles.m}
            aria-pressed={mutedOf(s)}
            aria-label={t('arrange.mute', { name })}
            onClick={() => toggleMute(s)}
          >
            M
          </button>
          {rowKey ? (
            <button
              type="button"
              className={styles.s}
              aria-pressed={solo.includes(rowKey)}
              aria-label={t('arrange.solo', { name })}
              onClick={() => toggleSolo(rowKey)}
            >
              S
            </button>
          ) : (
            <span className={styles.sSpace} />
          )}
        </div>
      </div>
    );
  };

  return (
    <section
      className={styles.mix}
      aria-label={t('workspace.view.mix')}
      data-testid="mix"
    >
      <div className={styles.body}>
        <div className={styles.mixer} role="group" aria-label={t('mix.mixer')}>
          <div className={styles.row}>
            {model.strips.length === 0 ? (
              <p className={styles.note}>{t('mix.noStrips')}</p>
            ) : (
              model.strips.map(strip)
            )}
            {model.returns.length > 0 ? (
              <div
                className={styles.group}
                role="group"
                aria-label={t('mix.returns')}
              >
                {model.returns.map(strip)}
              </div>
            ) : null}
            {strip(model.master)}
          </div>
          {model.returns.length === 0 ? (
            <p className={styles.hint}>{t('mix.noReturns')}</p>
          ) : null}
        </div>
        <aside
          className={styles.detail}
          aria-label={t('mix.detail')}
          data-testid="mix-detail"
        >
          {chosen ? (
            <>
              <h2 className={styles.detailTitle}>
                {t('mix.detail.title', { name: nameOf(chosen) })}
              </h2>
              <dl className={styles.values}>
                <dt>{t('mix.detail.kind')}</dt>
                <dd>{t(KIND_LABEL[chosen.kind])}</dd>
                <dt>{t('mix.detail.fader')}</dt>
                <dd>{t('mix.db', { db: faderLabel(chosen.gain) })}</dd>
                {chosen.kind !== 'master' ? (
                  <>
                    <dt>{t('mix.detail.pan')}</dt>
                    <dd>{panLabel(chosen.pan)}</dd>
                  </>
                ) : null}
                {chosen.kind === 'track' || chosen.kind === 'part'
                  ? model.returns.map((ret) => {
                      const db = own(chosen.sends, ret.id);
                      return [
                        <dt key={`t-${ret.id}`}>
                          {t('mix.detail.send', { ret: nameOf(ret) })}
                        </dt>,
                        <dd key={`d-${ret.id}`}>
                          {db === undefined || sendOff(db)
                            ? t('mix.send.off')
                            : t('mix.db', { db: faderLabel(db) })}
                        </dd>,
                      ];
                    })
                  : null}
                <dt>{t('mix.detail.insert')}</dt>
                <dd>{t('mix.insert.later')}</dd>
              </dl>
              <p className={styles.hint}>{t('mix.detail.hint')}</p>
            </>
          ) : (
            <p className={styles.hint}>{t('mix.detail.none')}</p>
          )}
        </aside>
      </div>
      <p className={styles.srOnly} aria-live="polite" data-testid="mix-live">
        {said}
      </p>
    </section>
  );
}
