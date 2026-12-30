/**
 * The song being written to a file (#328), or the last one until its
 * result was seen: read from the desktop when the frame comes (it goes on
 * without it) and followed while it runs.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { InsertEditor } from '../lib/engine/engine';
import {
  isOver,
  type ExportCommands,
  type ExportRequest,
  type ExportSetRequest,
  type ExportStems,
  type ExportView,
} from '../lib/songExport/songExport';

export const EXPORT_EVERY_MS = 250;

/** What the page knows of a file it had started, beside the desktop's view. */
export interface ExportJob {
  id: number;
  title: string;
  /** How long the song is. */
  seconds: number;
  /** The plugins it passes by because a run stopped in them. */
  skip: InsertEditor[];
  stems: ExportStems | null;
}

export interface SongExport {
  commands: ExportCommands;
  view: ExportView | null;
  /** Of `view`; null after the frame was left (the desktop has no title). */
  job: ExportJob | null;
  /** Seconds the writing still takes, once it can be told. */
  remaining: number | null;
  /** How far into the writing `view` was seen last (0–1); null = before it. */
  reached: number | null;
  /** The last file was given up (until the next begins). */
  gaveUp: boolean;
  start(request: ExportRequest, title: string): Promise<void>;
  startSet(request: ExportSetRequest): Promise<void>;
  /** `remove` = a setlist's songs that were written go too. */
  cancel(remove?: boolean): Promise<void>;
  dismiss(): Promise<void>;
}

/** Of one run: since when it writes, and how far it came. */
interface Course {
  id: number;
  since: number | null;
  reached: number | null;
}

export function useSongExport(
  commands: ExportCommands | null,
): SongExport | null {
  const [view, setView] = useState<ExportView | null>(null);
  const [course, setCourse] = useState<Course | null>(null);
  const [job, setJob] = useState<ExportJob | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  // An answer asked for before the latest action says how it was.
  const acts = useRef(0);
  // Of two reads the later one asked is right, whichever answers first.
  const reads = useRef({ asked: 0, taken: 0 });

  const take = useCallback((next: ExportView | null) => {
    setView(next?.phase === 'cancelled' ? null : next);
    if (!next) return;
    setCourse((was) => {
      const of =
        was?.id === next.id ? was : { id: next.id, since: null, reached: null };
      if (next.phase === 'writing')
        return {
          ...of,
          since: of.since ?? next.elapsedMs,
          reached: next.progress,
        };
      return next.phase === 'finishing' ? { ...of, reached: 1 } : of;
    });
  }, []);

  const read = useCallback(async () => {
    if (!commands) return;
    const act = acts.current;
    const n = (reads.current.asked += 1);
    const next = await commands.status();
    if (act !== acts.current || n < reads.current.taken) return;
    reads.current.taken = n;
    take(next);
    if (next?.phase === 'cancelled') {
      acts.current += 1;
      setGaveUp(true);
      await commands.dismiss();
    }
  }, [commands, take]);

  useEffect(() => {
    void Promise.resolve()
      .then(read)
      .catch(() => {});
  }, [read]);
  const running = view !== null && !isOver(view.phase);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(
      () => void read().catch(() => {}),
      EXPORT_EVERY_MS,
    );
    return () => window.clearInterval(timer);
  }, [running, read]);

  if (!commands) return null;
  const mine = view && course?.id === view.id ? course : null;
  const spent = view && mine?.since != null ? view.elapsedMs - mine.since : 0;
  return {
    commands,
    view,
    job: view && job?.id === view.id ? job : null,
    remaining:
      view?.phase === 'writing' && view.progress > 0.02 && spent >= 500
        ? ((spent / view.progress) * (1 - view.progress)) / 1000
        : null,
    reached: mine?.reached ?? null,
    gaveUp,
    start: async (request, title) => {
      acts.current += 1;
      setGaveUp(false);
      const next = await commands.start(request);
      acts.current += 1;
      setJob({
        id: next.id,
        title,
        seconds: request.seconds,
        skip: request.skip,
        stems: request.stems ?? null,
      });
      take(next);
    },
    startSet: async (request) => {
      acts.current += 1;
      setGaveUp(false);
      const next = await commands.startSet(request);
      acts.current += 1;
      setJob(null);
      take(next);
    },
    cancel: async (remove) => {
      await commands.cancel(remove);
      await read();
    },
    dismiss: async () => {
      acts.current += 1;
      setView(null);
      await commands.dismiss();
    },
  };
}
