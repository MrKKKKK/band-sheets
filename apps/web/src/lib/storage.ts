/**
 * localStorage helpers (docs/m3-plan.md, decision 9). Every access is wrapped
 * in try/catch: storage may be missing or throw (private mode, blocked site
 * data, quota). Failures are silent — the draft is a convenience, not the
 * saved file (Drive saving is M7).
 */

import type { LanguageChoice } from './i18n/i18n';
import { NOTE_NAME_MODES, type NoteNameMode } from './noteNames';
import type {
  BaseRecord,
  DraftRecord,
  SongIndex,
  SortOrder,
} from './syncTypes';
import type { ViewerSettings } from './viewerSettings';
import { normalizeDeviceSettings, type DeviceSettings } from './deviceSettings';
import { readLayout, type SavedLayout } from './visualizer/layout';

/** The subset of the Web Storage API these helpers use. */
export type KeyValueStorage = Pick<
  Storage,
  'getItem' | 'setItem' | 'removeItem'
>;

/** The M3-M6 single song id; kept only for migrateLegacyLocal. */
export const LOCAL_SONG_ID = 'local';

const PREFIX = 'band-sheets:';

export function draftKey(songId: string): string {
  return `${PREFIX}draft:${songId}`;
}

/** `window.localStorage`, or null when it is unavailable / throws. */
export function getLocalStorage(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function read(storage: KeyValueStorage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

/** Returns false when the write failed. */
function write(
  storage: KeyValueStorage | null,
  key: string,
  value: string,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Failures are swallowed (storage may throw). */
function remove(storage: KeyValueStorage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

function readJson(storage: KeyValueStorage | null, key: string): unknown {
  const text = read(storage, key);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A JSON DraftRecord, or a legacy raw-text draft (baseVersion null). */
export function loadDraftRecord(
  storage: KeyValueStorage | null,
  songId: string,
): DraftRecord | null {
  const raw = read(storage, draftKey(songId));
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (
      isRecord(v) &&
      v.v === 1 &&
      typeof v.text === 'string' &&
      (v.baseVersion === null || typeof v.baseVersion === 'string') &&
      typeof v.savedAt === 'string'
    ) {
      return {
        v: 1,
        text: v.text,
        baseVersion: v.baseVersion,
        savedAt: v.savedAt,
      };
    }
  } catch {
    // not JSON: legacy raw text
  }
  return { v: 1, text: raw, baseVersion: null, savedAt: '' };
}

export function saveDraftRecord(
  storage: KeyValueStorage | null,
  songId: string,
  d: DraftRecord,
): boolean {
  return write(storage, draftKey(songId), JSON.stringify(d));
}

export function removeDraft(
  storage: KeyValueStorage | null,
  songId: string,
): void {
  remove(storage, draftKey(songId));
}

export function baseKey(songId: string): string {
  return `${PREFIX}base:${songId}`;
}

export function loadBase(
  storage: KeyValueStorage | null,
  songId: string,
): BaseRecord | null {
  const v = readJson(storage, baseKey(songId));
  if (
    !isRecord(v) ||
    typeof v.fileId !== 'string' ||
    typeof v.version !== 'string' ||
    typeof v.modifiedTime !== 'string' ||
    typeof v.text !== 'string'
  ) {
    return null;
  }
  const b: BaseRecord = {
    fileId: v.fileId,
    version: v.version,
    modifiedTime: v.modifiedTime,
    text: v.text,
  };
  if (typeof v.device === 'string') b.device = v.device;
  return b;
}

export function saveBase(
  storage: KeyValueStorage | null,
  songId: string,
  b: BaseRecord,
): boolean {
  return write(storage, baseKey(songId), JSON.stringify(b));
}

/** Removes draft, base and viewer settings of a song. */
export function removeSongData(
  storage: KeyValueStorage | null,
  songId: string,
): void {
  remove(storage, draftKey(songId));
  remove(storage, baseKey(songId));
  remove(storage, viewerSettingsKey(songId));
  remove(storage, sessionPartKey(songId));
}

export const INDEX_KEY = `${PREFIX}index`;

/** Cached song list; an empty index when missing or broken. */
export function loadIndex(storage: KeyValueStorage | null): SongIndex {
  const v = readJson(storage, INDEX_KEY);
  if (!isRecord(v) || v.v !== 1 || !Array.isArray(v.songs)) {
    return { v: 1, songs: [] };
  }
  const songs = v.songs.filter(
    (e): e is SongIndex['songs'][number] =>
      isRecord(e) &&
      typeof e.songId === 'string' &&
      typeof e.title === 'string',
  );
  const idx: SongIndex = { v: 1, songs };
  if (typeof v.folderId === 'string') idx.folderId = v.folderId;
  if (typeof v.listedAt === 'string') idx.listedAt = v.listedAt;
  return idx;
}

export function saveIndex(
  storage: KeyValueStorage | null,
  idx: SongIndex,
): boolean {
  return write(storage, INDEX_KEY, JSON.stringify(idx));
}

export interface AuthRecord {
  accessToken: string;
  expiresAt: number;
}

export const AUTH_KEY = `${PREFIX}auth`;

export function loadAuth(storage: KeyValueStorage | null): AuthRecord | null {
  const v = readJson(storage, AUTH_KEY);
  if (
    !isRecord(v) ||
    typeof v.accessToken !== 'string' ||
    typeof v.expiresAt !== 'number' ||
    !Number.isFinite(v.expiresAt)
  ) {
    return null;
  }
  return { accessToken: v.accessToken, expiresAt: v.expiresAt };
}

/** null removes the stored auth. */
export function saveAuth(
  storage: KeyValueStorage | null,
  a: AuthRecord | null,
): void {
  if (a === null) remove(storage, AUTH_KEY);
  else write(storage, AUTH_KEY, JSON.stringify(a));
}

export const DEVICE_KEY = `${PREFIX}device`;

/** The device name, detected on first use and then fixed. */
export function loadDeviceName(
  storage: KeyValueStorage | null,
  detect: () => string,
): string {
  const saved = read(storage, DEVICE_KEY);
  if (saved) return saved;
  const name = detect();
  write(storage, DEVICE_KEY, name);
  return name;
}

/**
 * Device sync (issue #144) is on when signed in, unless this key is '0'
 * (then the M7 `.bandsheet` saving is used, as before #144).
 */
export const DEVICE_SYNC_KEY = `${PREFIX}device-sync`;
/** This browser's random sync device id (issue #142), never the display name. */
export const SYNC_DEVICE_KEY = `${PREFIX}sync-device`;

export function deviceSyncEnabled(storage: KeyValueStorage | null): boolean {
  return read(storage, DEVICE_SYNC_KEY) !== '0';
}

/**
 * 「自動で採用」 (#173): a mainline device puts its own edits into the
 * mainline at once; off, they stay in this device's layer until put in or
 * sent and adopted. Per device: '1' = on, '0' = off. Unset (#194): off in
 * the web app (edits are saved in my own layer), on in the desktop app
 * (it writes the mainline). Before #194 unset meant on everywhere, so web
 * devices that never touched it switched to off.
 */
export const AUTO_ADOPT_KEY = `${PREFIX}auto-adopt`;

export function autoAdoptEnabled(
  storage: KeyValueStorage | null,
  desktop = false,
): boolean {
  const v = read(storage, AUTO_ADOPT_KEY);
  return v === null ? desktop : v === '1';
}

export function setAutoAdopt(
  storage: KeyValueStorage | null,
  on: boolean,
): void {
  write(storage, AUTO_ADOPT_KEY, on ? '1' : '0');
}

/**
 * Sketches made on this device whose project does not carry the sketch
 * note yet (#175): the editor writes it once the project exists.
 */
export const SKETCH_PENDING_KEY = `${PREFIX}sketch-pending`;

export function pendingSketches(storage: KeyValueStorage | null): string[] {
  const value = readJson(storage, SKETCH_PENDING_KEY);
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}

export function setSketchPending(
  storage: KeyValueStorage | null,
  songId: string,
  pending: boolean,
): void {
  const ids = pendingSketches(storage).filter((id) => id !== songId);
  if (pending) ids.push(songId);
  if (ids.length === 0) remove(storage, SKETCH_PENDING_KEY);
  else write(storage, SKETCH_PENDING_KEY, JSON.stringify(ids));
}

/** Verdicts on my proposals already shown, per song: `<block id>@<at>` keys. */
export const seenVerdictsKey = (songId: string) =>
  `${PREFIX}seen-verdicts:${songId}`;

export function loadSeenVerdicts(
  storage: KeyValueStorage | null,
  songId: string,
): string[] {
  const value = readJson(storage, seenVerdictsKey(songId));
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}

export function saveSeenVerdicts(
  storage: KeyValueStorage | null,
  songId: string,
  keys: string[],
): void {
  write(storage, seenVerdictsKey(songId), JSON.stringify(keys));
}

/**
 * The editor text this device's file on Drive holds for a song (the base a
 * draft is imported from on the next open, issue #144).
 */
export const syncBaseKey = (songId: string) => `${PREFIX}sync-base:${songId}`;

export function loadSyncBase(
  storage: KeyValueStorage | null,
  songId: string,
): string | null {
  return read(storage, syncBaseKey(songId));
}

export function saveSyncBase(
  storage: KeyValueStorage | null,
  songId: string,
  text: string,
): void {
  write(storage, syncBaseKey(songId), text);
}

/** The sync device id, made on first use and then fixed. */
export function loadSyncDeviceId(
  storage: KeyValueStorage | null,
  make: () => string,
): string {
  const saved = read(storage, SYNC_DEVICE_KEY);
  if (saved) return saved;
  const id = make();
  write(storage, SYNC_DEVICE_KEY, id);
  return id;
}

/**
 * Moves the M3-M6 `local` draft (raw text) and its viewer settings to a new
 * song id, registers it in the index as a device-only song and removes the
 * old keys. Returns the new song id, or null when there was nothing to move
 * (so a second call is a no-op) or a write failed (old keys are kept).
 */
export function migrateLegacyLocal(
  storage: KeyValueStorage | null,
  newId: () => string,
  now: Date,
): string | null {
  const legacy = loadDraftRecord(storage, LOCAL_SONG_ID);
  if (!legacy) return null;
  const id = newId();
  const savedAt = legacy.savedAt || now.toISOString();
  const title = /^\{title:\s*(.*?)\s*\}\s*$/m.exec(legacy.text)?.[1] ?? '';
  const viewerText = read(storage, viewerSettingsKey(LOCAL_SONG_ID));
  let viewerOk = false;
  if (viewerText !== null) {
    try {
      JSON.parse(viewerText);
      viewerOk = true;
    } catch {
      // broken settings are dropped
    }
  }
  const idx = loadIndex(storage);
  const ok =
    saveDraftRecord(storage, id, { ...legacy, baseVersion: null, savedAt }) &&
    (!viewerOk ||
      write(storage, viewerSettingsKey(id), viewerText as string)) &&
    saveIndex(storage, {
      ...idx,
      songs: [
        ...idx.songs,
        {
          songId: id,
          title: title || '無題の曲',
          summary: '',
          parts: '',
          modifiedTime: savedAt,
        },
      ],
    });
  if (!ok) {
    removeDraft(storage, id);
    remove(storage, viewerSettingsKey(id));
    return null;
  }
  remove(storage, draftKey(LOCAL_SONG_ID));
  remove(storage, viewerSettingsKey(LOCAL_SONG_ID));
  return id;
}

/** Chord-chart input mode (per-viewer convenience). */
export type EditorMode = 'easy' | 'text';

export const EDITOR_MODE_KEY = `${PREFIX}editor-mode`;

export function loadEditorMode(storage: KeyValueStorage | null): EditorMode {
  return read(storage, EDITOR_MODE_KEY) === 'text' ? 'text' : 'easy';
}

export function saveEditorMode(
  storage: KeyValueStorage | null,
  mode: EditorMode,
): boolean {
  return write(storage, EDITOR_MODE_KEY, mode);
}

/**
 * Note names under the notes on the humming review screen S4 (per device; later moves to a settings file on
 * Drive, plan §4 「D2 で決めたこと」).
 */
export const NOTE_NAMES_KEY = `${PREFIX}note-names`;

export function loadNoteNameMode(
  storage: KeyValueStorage | null,
): NoteNameMode {
  const v = read(storage, NOTE_NAMES_KEY);
  return NOTE_NAME_MODES.find((m) => m.value === v)?.value ?? 'doremi';
}

export function saveNoteNameMode(
  storage: KeyValueStorage | null,
  mode: NoteNameMode,
): boolean {
  return write(storage, NOTE_NAMES_KEY, mode);
}

/** The PC song list's tab (#180), per device. */
export type ListTab = 'songs' | 'sets' | 'sketches';

export const LIST_TAB_KEY = `${PREFIX}list-tab`;

export function loadListTab(storage: KeyValueStorage | null): ListTab {
  const tab = read(storage, LIST_TAB_KEY);
  return tab === 'sketches' || tab === 'sets' ? tab : 'songs';
}

export function saveListTab(
  storage: KeyValueStorage | null,
  tab: ListTab,
): boolean {
  return write(storage, LIST_TAB_KEY, tab);
}

/** The tablet list's 「セットリスト / 曲」 (#178), per device; null = not chosen yet. */
export const TABLET_MODE_KEY = `${PREFIX}tablet-mode`;

export function loadTabletMode(
  storage: KeyValueStorage | null,
): 'sets' | 'songs' | null {
  const v = read(storage, TABLET_MODE_KEY);
  return v === 'sets' || v === 'songs' ? v : null;
}

export function saveTabletMode(
  storage: KeyValueStorage | null,
  mode: 'sets' | 'songs',
): boolean {
  return write(storage, TABLET_MODE_KEY, mode);
}

/**
 * A touch-only device saw a hardware keyboard once (#192): its editor then
 * shows the melody and drum tabs too. Per device, never cleared.
 */
export const HW_KEYBOARD_KEY = `${PREFIX}hw-keyboard`;

export function hasHardwareKeyboard(storage: KeyValueStorage | null): boolean {
  return read(storage, HW_KEYBOARD_KEY) === '1';
}

export function rememberHardwareKeyboard(
  storage: KeyValueStorage | null,
): boolean {
  return write(storage, HW_KEYBOARD_KEY, '1');
}

/** The settings dialog's values (#102), per device: JSON, see deviceSettings.ts. */
export const DEVICE_SETTINGS_KEY = `${PREFIX}settings`;

export function loadDeviceSettings(
  storage: KeyValueStorage | null,
): DeviceSettings {
  const text = read(storage, DEVICE_SETTINGS_KEY);
  if (text === null) return normalizeDeviceSettings(undefined);
  try {
    return normalizeDeviceSettings(JSON.parse(text));
  } catch {
    return normalizeDeviceSettings(undefined);
  }
}

export function saveDeviceSettings(
  storage: KeyValueStorage | null,
  s: DeviceSettings,
): boolean {
  return write(storage, DEVICE_SETTINGS_KEY, JSON.stringify(s));
}

/** The song lists' sort order (#180), per device; PC and tablet share it. */
export const LIST_ORDER_KEY = `${PREFIX}list-order`;

export function loadListOrder(storage: KeyValueStorage | null): SortOrder {
  return read(storage, LIST_ORDER_KEY) === 'title' ? 'title' : 'modified';
}

export function saveListOrder(
  storage: KeyValueStorage | null,
  order: SortOrder,
): boolean {
  return write(storage, LIST_ORDER_KEY, order);
}

/**
 * The song the desktop app's workspace showed last (#216): JSON
 * `{songId, at}`; at start the app asks 「前回のプロジェクトを開きますか？」.
 */
export const LAST_SONG_KEY = `${PREFIX}desktop-last-song`;

export type LastSong = { songId: string; at: string };

export function loadLastSong(storage: KeyValueStorage | null): LastSong | null {
  const v = readJson(storage, LAST_SONG_KEY);
  if (!isRecord(v) || typeof v.songId !== 'string' || !v.songId) return null;
  if (typeof v.at !== 'string') return null;
  return { songId: v.songId, at: v.at };
}

export function saveLastSong(
  storage: KeyValueStorage | null,
  last: LastSong,
): boolean {
  return write(storage, LAST_SONG_KEY, JSON.stringify(last));
}

/**
 * The display language this device chose (#212, D1-3: first-run setup and
 * 設定 › 一般・言語): 'system' | 'ja' | 'en'; unset = 'system'.
 */
export const LANGUAGE_KEY = `${PREFIX}language`;

export function loadLanguage(storage: KeyValueStorage | null): LanguageChoice {
  const v = read(storage, LANGUAGE_KEY);
  return v === 'ja' || v === 'en' || v === 'system' ? v : 'system';
}

export function saveLanguage(
  storage: KeyValueStorage | null,
  choice: LanguageChoice,
): boolean {
  return write(storage, LANGUAGE_KEY, choice);
}

/**
 * The desktop app's first-run setup (#216 D1-3) is done on this
 * installation: '1'. Never shown again once written.
 */
export const FIRST_RUN_KEY = `${PREFIX}desktop-first-run`;

export function firstRunDone(storage: KeyValueStorage | null): boolean {
  return read(storage, FIRST_RUN_KEY) === '1';
}

export function markFirstRunDone(storage: KeyValueStorage | null): boolean {
  return write(storage, FIRST_RUN_KEY, '1');
}

/**
 * 「SYNCROOM と併用」 starts without asking on this device (D8-4): '1'.
 */
export const SYNCROOM_NO_ASK_KEY = `${PREFIX}syncroom-no-ask`;

export function loadSyncroomNoAsk(storage: KeyValueStorage | null): boolean {
  return read(storage, SYNCROOM_NO_ASK_KEY) === '1';
}

export function saveSyncroomNoAsk(storage: KeyValueStorage | null): boolean {
  return write(storage, SYNCROOM_NO_ASK_KEY, '1');
}

/**
 * The input-latency "remainder" (ms) of each microphone, per device: JSON `{v:1, devices: {[deviceId]: ms}}`
 * (docs/mic-recording-plan.md §2.4). The key is the REAL `deviceId` of the opened track. The remainder may be
 * negative. Broken values read as "not measured yet".
 */
export const MIC_LATENCY_KEY = `${PREFIX}mic-latency`;

function loadMicDevices(
  storage: KeyValueStorage | null,
): Record<string, number> {
  const v = readJson(storage, MIC_LATENCY_KEY);
  if (!isRecord(v) || v.v !== 1 || !isRecord(v.devices)) return {};
  const out: [string, number][] = [];
  for (const [id, ms] of Object.entries(v.devices)) {
    if (typeof ms === 'number' && Number.isFinite(ms)) out.push([id, ms]);
  }
  // fromEntries defines own properties, so an id like "__proto__" is just a key
  return Object.fromEntries(out);
}

/** The remembered remainder (ms) of this microphone, or null when not measured / unreadable. */
export function loadMicRemainder(
  storage: KeyValueStorage | null,
  deviceId: string,
): number | null {
  if (!deviceId) return null;
  const devices = loadMicDevices(storage);
  return Object.hasOwn(devices, deviceId) ? devices[deviceId] : null;
}

/** Remembers the remainder; other microphones' values are kept. Returns false when it was not stored. */
export function saveMicRemainder(
  storage: KeyValueStorage | null,
  deviceId: string,
  remainderMs: number,
): boolean {
  if (!deviceId || !Number.isFinite(remainderMs)) return false;
  const devices = Object.fromEntries([
    ...Object.entries(loadMicDevices(storage)),
    [deviceId, remainderMs],
  ]);
  return write(storage, MIC_LATENCY_KEY, JSON.stringify({ v: 1, devices }));
}

export function viewerSettingsKey(songId: string): string {
  return `${PREFIX}viewer:${songId}`;
}

/** Parsed JSON of the stored viewer settings; undefined when missing / broken. */
export function loadViewerSettings(
  storage: KeyValueStorage | null,
  songId: string,
): unknown {
  const text = read(storage, viewerSettingsKey(songId));
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function saveViewerSettings(
  storage: KeyValueStorage | null,
  songId: string,
  s: ViewerSettings,
): boolean {
  return write(storage, viewerSettingsKey(songId), JSON.stringify(s));
}

/** The MIDI visualizer's choices on this device (#315). */
export const VISUALIZER_KEY = `${PREFIX}visualizer`;

export const VISUALIZER_VIEWS = ['kit', 'lanes', 'roll'] as const;
/** How fast the lanes and the piano roll flow. */
export const VISUALIZER_SPEEDS = ['slow', 'normal', 'fast'] as const;

export interface VisualizerSettings {
  /** The kit from above, a lane per pad, or the piano roll. */
  view: (typeof VISUALIZER_VIEWS)[number];
  speed: (typeof VISUALIZER_SPEEDS)[number];
  background: 'dark' | 'green' | 'blue';
  /** The port chosen for the drums; null = an aD5 when there is one. */
  drums: string | null;
  /** The port chosen for the keys; null = none yet. */
  keys: string | null;
  /** The piano roll's keyboard: all of it, or the octaves played. */
  range: 'all' | 'played';
  /** The piano roll names the chord (#342). */
  chords: boolean;
  /** … and its degree while the open song's key is known. */
  degrees: boolean;
  /** Where the pads are, per port. */
  layouts: Record<string, SavedLayout>;
}

export function loadVisualizerSettings(
  storage: KeyValueStorage | null,
): VisualizerSettings {
  const v = readJson(storage, VISUALIZER_KEY);
  const r = isRecord(v) ? v : {};
  return {
    view: VISUALIZER_VIEWS.find((view) => view === r.view) ?? 'kit',
    speed: VISUALIZER_SPEEDS.find((speed) => speed === r.speed) ?? 'normal',
    background:
      r.background === 'green' || r.background === 'blue'
        ? r.background
        : 'dark',
    drums: typeof r.drums === 'string' && r.drums ? r.drums : null,
    keys: typeof r.keys === 'string' && r.keys ? r.keys : null,
    range: r.range === 'played' ? 'played' : 'all',
    chords: r.chords !== false,
    degrees: r.degrees !== false,
    // fromEntries defines own properties, so a name like "__proto__" is just a key
    layouts: Object.fromEntries(
      Object.entries(isRecord(r.layouts) ? r.layouts : {}).map(([name, l]) => [
        name,
        readLayout(l),
      ]),
    ),
  };
}

export function saveVisualizerSettings(
  storage: KeyValueStorage | null,
  s: VisualizerSettings,
): boolean {
  return write(storage, VISUALIZER_KEY, JSON.stringify(s));
}

/** In-memory storage for tests and stories. */
export function createMemoryStorage(
  initial: Record<string, string> = {},
): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

/**
 * The part this device's player plays in a song (D5-3a, #231, session
 * mode's 「自分のパート」; the engine part id), per song.
 */
export function sessionPartKey(songId: string): string {
  return `${PREFIX}session-part:${songId}`;
}

export function loadSessionPart(
  storage: KeyValueStorage | null,
  songId: string,
): string | null {
  return read(storage, sessionPartKey(songId)) || null;
}

export function saveSessionPart(
  storage: KeyValueStorage | null,
  songId: string,
  part: string | null,
): void {
  if (part) write(storage, sessionPartKey(songId), part);
  else remove(storage, sessionPartKey(songId));
}

/**
 * The songs of a setlist that are written to files in their own key and
 * tempo, with their recordings (#328): the rows' keys (`SetRow.key`). This
 * device's; the setlist itself does not say it.
 */
const setOriginalsKey = (setId: string) => `${PREFIX}set-originals:${setId}`;

export function loadSetOriginals(
  storage: KeyValueStorage | null,
  setId: string,
): string[] {
  try {
    const kept: unknown = JSON.parse(
      read(storage, setOriginalsKey(setId)) ?? '[]',
    );
    return Array.isArray(kept)
      ? kept.filter((k): k is string => typeof k === 'string')
      : [];
  } catch {
    return [];
  }
}

export function saveSetOriginals(
  storage: KeyValueStorage | null,
  setId: string,
  keys: readonly string[],
): void {
  if (keys.length > 0)
    write(storage, setOriginalsKey(setId), JSON.stringify(keys));
  else remove(storage, setOriginalsKey(setId));
}
