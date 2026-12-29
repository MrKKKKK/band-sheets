/**
 * The MIDI visualizer's window (#315, docs/midi-visualizer-design.md §4–§5;
 * canvas 「ICE デスクトップUI案」 › MIDI ビジュアライザー): `#/visualizer`,
 * the drum kit from above, whose pads light up as they are hit, or a lane per
 * pad, up which each hit flows; or the piano roll of a keyboard.
 *
 * What is played never goes through React: `listenToDevice` hands the events
 * to the stage (`lib/visualizer/stage.ts`), and frames are drawn on the
 * canvas only while something moves. The bar shows while the mouse moves, so
 * a stream does not show it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { KitPanel } from '../components/Visualizer/KitPanel';
import { LaneOrderEditor } from '../components/Visualizer/LaneOrderEditor';
import { LayoutEditor } from '../components/Visualizer/LayoutEditor';
import { useSongKey } from '../hooks/useSongKey';
import { useT } from '../hooks/useT';
import type { ChannelFactory } from '../lib/popout/popout';
import {
  loadVisualizerSettings,
  saveVisualizerSettings,
  VISUALIZER_SPEEDS,
  type KeyValueStorage,
  type VisualizerSettings,
} from '../lib/storage';
import { drawKit, type KitOptions } from '../lib/visualizer/drawKit';
import { drawLanes, flowing } from '../lib/visualizer/drawLanes';
import { CHORD_FONT } from '../lib/visualizer/drawChord';
import { drawRoll, type ChordOptions } from '../lib/visualizer/drawRoll';
import { FLOW } from '../lib/visualizer/flow';
import { PAD_NAMES, PADS } from '../lib/visualizer/kit';
import {
  FIRST_LAYOUT,
  laneOrder,
  type SavedLayout,
} from '../lib/visualizer/layout';
import { listenToDevice, type ListenState } from '../lib/visualizer/listen';
import { newRoll, press, readChord, rolling } from '../lib/visualizer/roll';
import { hear, known, moving, newStage } from '../lib/visualizer/stage';
import { newTrails, trace } from '../lib/visualizer/trails';
import type {
  KitChange,
  Pad,
  PlayedAs,
  VisualizerCommands,
} from '../lib/visualizer/visualizer';
import styles from './VisualizerScreen.module.css';

export type VisualizerScreenProps = {
  commands: VisualizerCommands;
  storage: KeyValueStorage | null;
  /** How long the bar stays after the mouse stops. */
  barMs?: number;
  /** Tests: the channel to the main window. */
  channels?: ChannelFactory;
};

const BAR_MS = 3000;
/** Hits this close together may be one, felt by several pads. */
const SHAKE_MS = 50;
const VIEW_CHOICES = [
  { value: 'kit', label: 'visualizer.view.kit' },
  { value: 'lanes', label: 'visualizer.view.lanes' },
  { value: 'roll', label: 'visualizer.view.roll' },
] as const;
const PICTURES = {
  kit: 'visualizer.kit',
  lanes: 'visualizer.lanes',
  roll: 'visualizer.roll',
} as const;
const RANGE_CHOICES = [
  { value: 'all', label: 'visualizer.range.all' },
  { value: 'played', label: 'visualizer.range.played' },
] as const;
const SPEED_NAMES = {
  slow: 'visualizer.speed.slow',
  normal: 'visualizer.speed.normal',
  fast: 'visualizer.speed.fast',
} as const;
const BACKGROUND_CHOICES = [
  { value: 'dark', label: 'visualizer.background.dark' },
  { value: 'green', label: 'visualizer.background.green' },
  { value: 'blue', label: 'visualizer.background.blue' },
] as const;
/** The bar is in use: under the pointer, reached by Tab, or a list is open. */
const IN_USE =
  ':hover, :has(:focus-visible)' +
  (globalThis.CSS?.supports?.('selector(select:open)')
    ? ', :has(select:open)'
    : '');
const REDUCED = '(prefers-reduced-motion: reduce)';

/** `as` = what was listened for: another view's state is not this one's. */
type Found = ListenState & { as: PlayedAs };

function sameState(a: Found | null, b: Found): boolean {
  return (
    a !== null &&
    a.as === b.as &&
    a.device === b.device &&
    a.error === b.error &&
    a.inputs.join('\n') === b.inputs.join('\n')
  );
}

export function VisualizerScreen({
  commands,
  storage,
  barMs = BAR_MS,
  channels,
}: VisualizerScreenProps) {
  const t = useT();
  const [settings, setSettings] = useState(() =>
    loadVisualizerSettings(storage),
  );
  const [found, setFound] = useState<Found | null>(null);
  const [onTop, setOnTop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [error, setError] = useState('');
  const [barShown, setBarShown] = useState(false);
  const [unknown, setUnknown] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const device = useRef<HTMLSelectElement>(null);
  const [stage] = useState(newStage);
  const [trails] = useState(newTrails);
  const [roll] = useState(newRoll);
  const { background, chords, degrees, range, speed, view } = settings;
  const songKey = useSongKey(channels);
  const playedAs: PlayedAs = view === 'roll' ? 'keys' : 'drums';
  const chosen = settings[playedAs];
  const heard = found?.as === playedAs ? found : null;
  const offline = heard !== null && heard.device === null;
  /** 「配置を直す」, or the lanes' order: the instrument it is for and what it looks like now. */
  const [editing, setEditing] = useState<{
    device: string;
    layout: SavedLayout;
  } | null>(null);
  const [selected, setSelected] = useState<Pad | null>(null);
  /** A china was hit: it has a frame too. */
  const [china, setChina] = useState(false);
  /** Whose layout is shown; null = no instrument yet. */
  const instrument = heard?.device ?? chosen;
  const layout =
    editing?.layout ??
    (instrument !== null && Object.hasOwn(settings.layouts, instrument)
      ? settings.layouts[instrument]
      : FIRST_LAYOUT);
  const isEditing = editing !== null;
  /** 「パッドを割り当てる」: the instrument it is for. */
  const [assigning, setAssigning] = useState<string | null>(null);
  const [lastHit, setLastHit] = useState<{
    note: number;
    velocity: number;
  } | null>(null);
  const [notes, setNotes] = useState<KitChange[]>([]);
  // Unplugged, or another one is heard: its hits are not this kit's.
  if (assigning !== null && heard && heard.device !== assigning)
    setAssigning(null);

  // --- the picture -------------------------------------------------------
  const options = useRef<
    | (Omit<KitOptions, 'width' | 'height'> & {
        view: VisualizerSettings['view'];
        lanes: SavedLayout;
        flow: number;
        range: VisualizerSettings['range'];
        damper: string;
        chord: ChordOptions | null;
      })
    | null
  >(null);
  const frame = useRef(0);
  const paint = useCallback(() => {
    if (frame.current) return;
    const draw = () => {
      frame.current = 0;
      const c = canvas.current;
      const ctx = c?.getContext('2d');
      if (!c || !ctx || !options.current) return;
      const { clientWidth: width, clientHeight: height } = c;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr);
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const now = performance.now();
      const o = { ...options.current, width, height };
      let more = moving(stage, now);
      if (o.view === 'roll') {
        readChord(roll, now);
        drawRoll(ctx, roll, now, o);
        more = rolling(roll, now, o);
      } else if (o.view === 'lanes') {
        const lanes = laneOrder(o.lanes, stage.china);
        drawLanes(ctx, stage, trails, now, { ...o, lanes });
        more ||= flowing(trails, now, o);
      } else drawKit(ctx, stage, now, o);
      if (more) frame.current = requestAnimationFrame(draw);
    };
    frame.current = requestAnimationFrame(draw);
  }, [stage, trails, roll]);

  useEffect(() => {
    const motion = window.matchMedia?.(REDUCED);
    const update = () => {
      options.current = {
        view,
        flow: FLOW[speed],
        range,
        damper: t('visualizer.damper'),
        chord: chords
          ? {
              key: songKey,
              degree: degrees,
              keyName: (key) => t('visualizer.chord.key', { key }),
              bass: t('visualizer.chord.bass'),
              unreadable: t('visualizer.chord.unreadable'),
            }
          : null,
        background,
        layout: layout.places,
        lanes: layout,
        mirrored: layout.mirrored,
        names: Object.fromEntries(
          PADS.map((pad) => [pad, t(PAD_NAMES[pad])]),
        ) as Record<Pad, string>,
        gauge: [
          t('visualizer.gauge.open'),
          t('visualizer.gauge.half'),
          t('visualizer.gauge.closed'),
        ],
        dim: offline && !isEditing,
        still: motion?.matches ?? false,
      };
      paint();
    };
    update();
    motion?.addEventListener('change', update);
    return () => motion?.removeEventListener('change', update);
  }, [
    view,
    speed,
    range,
    chords,
    degrees,
    songKey,
    background,
    offline,
    isEditing,
    layout,
    paint,
    t,
  ]);

  useEffect(() => {
    const c = canvas.current;
    // The names' font may come after the first frame.
    void document.fonts?.ready.then(paint);
    // Only the canvas uses it: nothing else would load it.
    void document.fonts?.load(CHORD_FONT, 'C').then(paint, () => {});
    window.addEventListener('resize', paint);
    const seen =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(paint);
    if (c) seen?.observe(c);
    return () => {
      window.removeEventListener('resize', paint);
      seen?.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [paint]);

  /** The view whose layout is changed. */
  const choosing = useRef<VisualizerSettings['view'] | null>(null);
  useEffect(() => {
    choosing.current = isEditing ? view : null;
  }, [isEditing, view]);
  const teaching = useRef(false);
  const held = useRef(false);
  const onHold = useCallback((on: boolean) => {
    held.current = on;
  }, []);
  const strongest = useRef({ at: -Infinity, velocity: 0 });
  useEffect(() => {
    teaching.current = assigning !== null;
  }, [assigning]);

  // --- the instrument ----------------------------------------------------
  useEffect(() => {
    const onReset = () => {
      // The pads stay the same: only what is lit is over.
      Object.assign(stage, { ...newStage(), china: stage.china });
      Object.assign(trails, newTrails());
      Object.assign(roll, newRoll());
      paint();
    };
    const stop = listenToDevice({
      commands,
      playedAs,
      chosen,
      onState: (state) => {
        const next = { ...state, as: playedAs };
        setFound((last) => (sameState(last, next) ? last : next));
      },
      onEvents: (events) => {
        const now = performance.now();
        for (const event of events) {
          if (playedAs === 'keys') {
            press(roll, event, now);
            continue;
          }
          hear(stage, event, now);
          trace(trails, event, now);
          if (event.type !== 'hit') continue;
          // The panel shows what was hit, only while it is open.
          if (teaching.current && !held.current) {
            const { note, velocity } = event;
            // A pad shakes its neighbours: the hardest of them counts. A
            // pedal's own note comes after the cymbal it shook.
            const last = strongest.current;
            if (
              event.replaces ||
              now - last.at > SHAKE_MS ||
              velocity > last.velocity
            ) {
              strongest.current = { at: now, velocity };
              setLastHit({ note, velocity });
            }
          }
          if (!event.pad) continue;
          if (event.pad === 'china') setChina(true);
          // While the layout is changed, a hit chooses its pad (the kick
          // has no lane).
          if (
            choosing.current === 'kit' ||
            (choosing.current === 'lanes' && event.pad !== 'kick')
          )
            setSelected(event.pad);
        }
        paint();
      },
      onReset,
    });
    return () => {
      stop();
      // A key still down is not told to be let go any more.
      onReset();
    };
  }, [commands, playedAs, chosen, stage, trails, roll, paint]);

  // --- the bar -----------------------------------------------------------
  const hide = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showBar = useCallback(() => {
    setBarShown(true);
    clearTimeout(hide.current);
    const later = () => {
      hide.current = setTimeout(() => {
        if (bar.current?.matches(IN_USE)) later();
        else setBarShown(false);
      }, barMs);
    };
    later();
  }, [barMs]);
  useEffect(() => () => clearTimeout(hide.current), []);

  // Read while the bar shows: a hit never renders anything.
  useEffect(() => {
    if (!barShown) return;
    const read = () => {
      const u = stage.unknown;
      setUnknown(
        u
          ? t('visualizer.unknown', {
              note: u.note,
              velocity: u.velocity,
              count: u.count,
            })
          : '',
      );
    };
    read();
    const timer = setInterval(read, 500);
    return () => clearInterval(timer);
  }, [barShown, stage, t]);

  // --- the window --------------------------------------------------------
  useEffect(() => {
    document.title = 'ICE · MIDI ビジュアライザー';
    let gone = false;
    const read = (first: boolean) =>
      commands
        .settings()
        .then((s) => {
          if (gone) return;
          if (first) setOnTop(s.onTop);
          setFullscreen(s.fullscreen);
        })
        .catch(() => {});
    void read(true);
    const onResize = () => void read(false);
    window.addEventListener('resize', onResize);
    return () => {
      gone = true;
      window.removeEventListener('resize', onResize);
    };
  }, [commands]);
  const run = async (action: () => Promise<void>) => {
    setError('');
    try {
      await action();
    } catch (e) {
      setError(t('popout.actionFailed', { message: String(e) }));
    }
  };
  const changeFullscreen = (on: boolean) =>
    void run(async () => {
      await commands.setFullscreen(on);
      setFullscreen(on);
    });

  // Wherever the focus is: the button that began the editing is hidden.
  const escape = useRef(() => {});
  useEffect(() => {
    escape.current = () => {
      if (isEditing) setEditing(null);
      else if (assigning !== null) setAssigning(null);
      else if (fullscreen) changeFullscreen(false);
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat) escape.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const change = (next: Partial<VisualizerSettings>) => {
    const changed = { ...settings, ...next };
    setSettings(changed);
    saveVisualizerSettings(storage, changed);
  };
  const finish = () => {
    if (editing)
      change({
        layouts: { ...settings.layouts, [editing.device]: editing.layout },
      });
    setEditing(null);
  };
  const inputs = [...new Set(found?.inputs ?? [])];

  return (
    <div
      className={`${styles.screen} ${barShown || offline || isEditing || assigning !== null ? '' : styles.quiet}`}
      onPointerMove={showBar}
      onPointerDown={showBar}
      onFocus={showBar}
      data-testid="visualizer-screen"
    >
      <canvas
        ref={canvas}
        className={styles.canvas}
        role="img"
        aria-label={t(PICTURES[view])}
      />
      {offline && !isEditing ? (
        <section className={styles.offline} aria-labelledby="offline-title">
          <h1 id="offline-title">
            {t(
              playedAs === 'keys' && chosen === null
                ? 'visualizer.offline.keysTitle'
                : 'visualizer.offline.title',
            )}
          </h1>
          <p>
            {chosen !== null
              ? t('visualizer.offline.chosen', { name: chosen })
              : playedAs === 'keys'
                ? t('visualizer.offline.keys')
                : t('visualizer.offline.auto')}
          </p>
          {inputs.length > 0 ? (
            <p className={styles.found}>
              {t('visualizer.offline.found', { names: inputs.join(' / ') })}
            </p>
          ) : null}
          {heard.error ? (
            <p className={styles.error}>
              {t('visualizer.offline.error', { message: heard.error })}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => {
              showBar();
              device.current?.focus();
            }}
          >
            {t('visualizer.offline.choose')}
          </button>
        </section>
      ) : null}
      {editing && view === 'lanes' ? (
        <LaneOrderEditor
          layout={editing.layout}
          onLayout={(next) => setEditing({ ...editing, layout: next })}
          china={china}
          selected={selected}
          onSelect={setSelected}
          onCancel={() => setEditing(null)}
          onDone={finish}
        />
      ) : null}
      {editing && view === 'kit' ? (
        <LayoutEditor
          layout={editing.layout}
          onLayout={(next) => setEditing({ ...editing, layout: next })}
          notes={notes}
          pads={PADS.filter((pad) => pad !== 'china' || china)}
          selected={selected}
          onSelect={setSelected}
          onCancel={() => setEditing(null)}
          onDone={finish}
        />
      ) : null}
      {assigning !== null ? (
        <KitPanel
          commands={commands}
          device={assigning}
          hit={lastHit}
          onHold={onHold}
          onChange={(note) => {
            known(stage, note);
            paint();
          }}
          onClose={() => setAssigning(null)}
        />
      ) : null}
      <div
        ref={bar}
        hidden={isEditing || assigning !== null}
        className={`${styles.bar} ${barShown ? '' : styles.hidden}`}
        role="toolbar"
        aria-label={t('visualizer.bar')}
        data-testid="visualizer-bar"
      >
        <div
          role="group"
          aria-label={t('visualizer.view')}
          className={styles.choices}
        >
          {VIEW_CHOICES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === view}
              onClick={() => change({ view: value })}
            >
              {t(label)}
            </button>
          ))}
        </div>
        {view !== 'kit' ? (
          <label className={styles.field}>
            {t('visualizer.speed')}
            <select
              value={speed}
              onChange={(e) => {
                const next = VISUALIZER_SPEEDS.find(
                  (s) => s === e.target.value,
                );
                if (next) change({ speed: next });
              }}
            >
              {VISUALIZER_SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {t(SPEED_NAMES[s])}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {view === 'roll' ? (
          <div
            role="group"
            aria-label={t('visualizer.range')}
            className={styles.choices}
          >
            {RANGE_CHOICES.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={value === range}
                onClick={() => change({ range: value })}
              >
                {t(label)}
              </button>
            ))}
          </div>
        ) : null}
        {view === 'roll' ? (
          <>
            <label className={styles.field}>
              <input
                type="checkbox"
                checked={chords}
                onChange={(e) => change({ chords: e.target.checked })}
              />
              {t('visualizer.chord.show')}
            </label>
            <label className={styles.field}>
              <input
                type="checkbox"
                checked={degrees}
                disabled={!chords}
                onChange={(e) => change({ degrees: e.target.checked })}
              />
              {t('visualizer.chord.degrees')}
            </label>
          </>
        ) : null}
        <label className={styles.field}>
          {t('visualizer.device')}
          <select
            ref={device}
            value={chosen ?? ''}
            onChange={(e) => change({ [playedAs]: e.target.value || null })}
          >
            <option value="">
              {t(
                playedAs === 'keys'
                  ? 'visualizer.device.none'
                  : 'visualizer.device.auto',
              )}
            </option>
            {chosen !== null && !inputs.includes(chosen) ? (
              <option value={chosen}>
                {t('visualizer.device.missing', { name: chosen })}
              </option>
            ) : null}
            {inputs.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div
          role="group"
          aria-label={t('visualizer.background')}
          className={styles.choices}
        >
          {BACKGROUND_CHOICES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === background}
              onClick={() => change({ background: value })}
            >
              {t(label)}
            </button>
          ))}
        </div>
        {view !== 'roll' ? (
          <button
            type="button"
            disabled={instrument === null}
            onClick={() => {
              if (instrument === null) return;
              setSelected(null);
              setNotes([]);
              commands
                .kit(instrument)
                .then((kit) => setNotes(kit.notes))
                .catch(() => {});
              setEditing({ device: instrument, layout });
            }}
          >
            {t(
              view === 'lanes'
                ? 'visualizer.order.edit'
                : 'visualizer.layout.edit',
            )}
          </button>
        ) : null}
        {view !== 'roll' ? (
          <button
            type="button"
            disabled={!heard?.device}
            onClick={() => {
              const { unknown: u } = stage;
              setLastHit(u && { note: u.note, velocity: u.velocity });
              setAssigning(heard?.device ?? null);
            }}
          >
            {t('visualizer.assign.edit')}
          </button>
        ) : null}
        <label className={styles.field}>
          <input
            type="checkbox"
            checked={onTop}
            onChange={(e) => {
              const on = e.target.checked;
              void run(async () => {
                await commands.setOnTop(on);
                setOnTop(on);
              });
            }}
          />
          {t('popout.onTop')}
        </label>
        <button
          type="button"
          aria-pressed={fullscreen}
          onClick={() => changeFullscreen(!fullscreen)}
        >
          {t('popout.fullscreen')}
        </button>
        {unknown && view !== 'roll' ? (
          <span className={styles.unknown}>{unknown}</span>
        ) : null}
        {error ? (
          <span className={styles.error} role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </div>
  );
}
