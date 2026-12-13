import { useEffect, useId, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import type { MessageKey } from '../../lib/i18n/i18n';
import { cloudLabel, cloudOf } from '../../lib/sync/desktopFolder';
import { LanguagePicker } from '../LanguagePicker/LanguagePicker';
import styles from './FirstRun.module.css';

export type FirstRunStep = 'language' | 'folder' | 'device' | 'audio';

const STEPS: readonly { id: FirstRunStep; label: MessageKey }[] = [
  { id: 'language', label: 'firstRun.step.language' },
  { id: 'folder', label: 'firstRun.step.folder' },
  { id: 'device', label: 'firstRun.step.device' },
  { id: 'audio', label: 'firstRun.step.audio' },
];

export type FirstRunProps = {
  /** The sync folder now (null = none). */
  root: string | null;
  /** This device's names now. */
  name: string;
  owner: string;
  /** This device's code (D-XXXX-XX); null while it is read. */
  code: string | null;
  /** Opens the OS folder picker and sets the folder; null = cancelled. */
  onPickFolder: () => Promise<{ path: string; songs: number } | null>;
  /** 「あとで決める」 after a folder was chosen: no folder again. */
  onClearFolder: () => Promise<void>;
  onSaveProfile: (name: string, owner: string) => Promise<void>;
  /** 「はじめる」: the setup is done. */
  onDone: () => void;
  /** The step shown first (stories). */
  initialStep?: FirstRunStep;
};

/**
 * The desktop app's first-run setup (#216 D1-3; canvas 「ICE デスクトップ
 * UI案」 › 初回セットアップ): language → sync folder → device name → audio,
 * once per installation. Every choice can be changed later in the settings.
 */
export function FirstRun({
  root,
  name: startName,
  owner: startOwner,
  code,
  onPickFolder,
  onClearFolder,
  onSaveProfile,
  onDone,
  initialStep = 'language',
}: FirstRunProps) {
  const t = useT();
  const [step, setStep] = useState<FirstRunStep>(initialStep);
  const [where, setWhere] = useState<'pick' | 'later'>('pick');
  const [songs, setSongs] = useState<number | null>(null);
  const [name, setName] = useState(startName);
  const [owner, setOwner] = useState(startOwner);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const index = STEPS.findIndex((s) => s.id === step);
  const next = STEPS[index + 1];

  // A new step: its heading takes the focus (and is read out).
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [step]);

  const run = async (failed: MessageKey, f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      return true;
    } catch (e) {
      console.warn('[first-run]', e);
      setError(t(failed));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const goNext = async () => {
    if (step === 'folder' && where === 'later' && root) {
      if (!(await run('firstRun.folder.failed', onClearFolder))) return;
      setSongs(null);
    }
    if (
      step === 'device' &&
      (name.trim() !== startName || owner.trim() !== startOwner)
    ) {
      const ok = await run('firstRun.device.failed', () =>
        onSaveProfile(name.trim(), owner.trim()),
      );
      if (!ok) return;
    }
    setError(null);
    if (next) setStep(next.id);
    else onDone();
  };

  const pick = () =>
    void run('firstRun.folder.failed', async () => {
      const picked = await onPickFolder();
      if (picked) setSongs(picked.songs);
    });

  const canGoOn =
    !busy &&
    (step !== 'folder' || where === 'later' || root !== null) &&
    (step !== 'device' || name.trim() !== '');
  const cloud = root ? cloudOf(root) : null;
  const titleKey: MessageKey =
    step === 'language'
      ? 'firstRun.language.title'
      : step === 'folder'
        ? 'firstRun.folder.title'
        : step === 'device'
          ? 'firstRun.device.title'
          : 'firstRun.audio.title';

  return (
    <div className={styles.page} data-testid="first-run">
      <div className={styles.card}>
        <aside className={styles.side} aria-label={t('firstRun.steps')}>
          <strong className={styles.brand}>{t('workspace.brand')}</strong>
          <p className={styles.lead}>{t('firstRun.lead')}</p>
          <ol className={styles.steps}>
            {STEPS.map((s, i) => (
              <li
                key={s.id}
                className={`${styles.step} ${
                  i < index ? styles.done : i === index ? styles.current : ''
                }`}
                aria-current={i === index ? 'step' : undefined}
              >
                <span className={styles.mark} aria-hidden="true">
                  {i < index ? '✓' : i + 1}
                </span>
                {t(s.label)}
                {i < index ? (
                  <span className={styles.srOnly}> {t('firstRun.done')}</span>
                ) : null}
              </li>
            ))}
          </ol>
        </aside>
        <main className={styles.main}>
          <p className={styles.progress}>
            {t('firstRun.progress', { n: index + 1, total: STEPS.length })}
          </p>
          <h1 ref={headingRef} tabIndex={-1} className={styles.title}>
            {t(titleKey)}
          </h1>

          {step === 'language' ? <LanguagePicker dark /> : null}

          {step === 'folder' ? (
            <>
              <p className={styles.text}>{t('firstRun.folder.lead')}</p>
              <div className={styles.options}>
                <label
                  className={`${styles.option} ${where === 'pick' ? styles.chosen : ''}`}
                >
                  <input
                    type="radio"
                    name={`${id}-where`}
                    checked={where === 'pick'}
                    onChange={() => setWhere('pick')}
                  />
                  <span className={styles.optionBody}>
                    <strong>{t('firstRun.folder.pick')}</strong>
                    <span className={styles.folderRow}>
                      <span
                        className={styles.path}
                        data-testid="first-run-folder"
                      >
                        {root ?? t('firstRun.folder.none')}
                      </span>
                      <button
                        type="button"
                        className={styles.secondary}
                        onClick={pick}
                        disabled={busy || where !== 'pick'}
                      >
                        {root
                          ? t('firstRun.folder.change')
                          : t('firstRun.folder.choose')}
                      </button>
                    </span>
                    {root ? (
                      <span className={styles.found}>
                        {[
                          cloud ? cloudLabel(cloud) : null,
                          songs !== null
                            ? t('firstRun.folder.found', { count: songs })
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    ) : null}
                  </span>
                </label>
                <label
                  className={`${styles.option} ${where === 'later' ? styles.chosen : ''}`}
                >
                  <input
                    type="radio"
                    name={`${id}-where`}
                    checked={where === 'later'}
                    onChange={() => setWhere('later')}
                  />
                  <span className={styles.optionBody}>
                    <strong>{t('firstRun.folder.later')}</strong>
                    <span className={styles.muted}>
                      {t('firstRun.folder.laterNote')}
                    </span>
                  </span>
                </label>
              </div>
            </>
          ) : null}

          {step === 'device' ? (
            <>
              <p className={styles.text}>{t('firstRun.device.lead')}</p>
              <div className={styles.fields}>
                <label htmlFor={`${id}-name`} className={styles.muted}>
                  {t('firstRun.device.name')}
                </label>
                <input
                  id={`${id}-name`}
                  className={styles.input}
                  value={name}
                  maxLength={100}
                  onChange={(e) => setName(e.target.value)}
                />
                <label htmlFor={`${id}-owner`} className={styles.muted}>
                  {t('firstRun.device.owner')}
                </label>
                <input
                  id={`${id}-owner`}
                  className={styles.input}
                  value={owner}
                  maxLength={100}
                  onChange={(e) => setOwner(e.target.value)}
                />
                <span className={styles.muted}>
                  {t('firstRun.device.code')}
                </span>
                <span className={styles.codeRow}>
                  <span className={styles.code} data-testid="first-run-code">
                    {code ?? '…'}
                  </span>
                  <span className={styles.muted}>
                    {t('firstRun.device.codeHint')}
                  </span>
                </span>
              </div>
            </>
          ) : null}

          {step === 'audio' ? (
            <p className={styles.later} data-testid="first-run-audio">
              {t('firstRun.audio.later')}
            </p>
          ) : null}

          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}

          <div className={styles.footer}>
            {index > 0 ? (
              <button
                type="button"
                className={styles.secondary}
                onClick={() => {
                  setError(null);
                  setStep(STEPS[index - 1].id);
                }}
                disabled={busy}
              >
                {t('firstRun.back')}
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              className={styles.primary}
              onClick={() => void goNext()}
              disabled={!canGoOn}
            >
              {next
                ? t('firstRun.next', { step: t(next.label) })
                : t('firstRun.start')}
            </button>
          </div>
        </main>
      </div>
    </div>
  );
}
