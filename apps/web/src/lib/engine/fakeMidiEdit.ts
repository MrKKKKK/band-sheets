/** The open MIDI clips in memory, for tests and stories: the core's rules, roughly. */
import { shiftOf, stretchOf } from '../pianoRoll';
import type { BlobNotes } from './engine';
import type {
  EditedNote,
  MidiEdit,
  MidiEditClip,
  MidiEditCommands,
  MidiEditView,
  TrackKit,
} from './midiEdit';
import { ZONES } from '../visualizer/kit';
import type { KitChange, Pad, Zone } from '../visualizer/visualizer';

const GM: KitChange[] = [
  { note: 36, pad: 'kick' },
  { note: 37, pad: 'snare', zone: 'sideStick' },
  { note: 38, pad: 'snare' },
  { note: 40, pad: 'snare', zone: 'rim' },
  { note: 41, pad: 'tom3' },
  { note: 42, pad: 'hiHat' },
  { note: 44, pad: 'hiHat', zone: 'foot' },
  { note: 45, pad: 'tom2' },
  { note: 46, pad: 'hiHat' },
  { note: 49, pad: 'crash1' },
  { note: 50, pad: 'tom1' },
  { note: 51, pad: 'ride' },
  { note: 52, pad: 'china' },
  { note: 53, pad: 'ride', zone: 'cup' },
  { note: 55, pad: 'splash' },
  { note: 57, pad: 'crash2' },
];
/** The aD5's: one hi-hat note, however open. */
const AD5: KitChange[] = [
  { note: 36, pad: 'kick' },
  { note: 38, pad: 'snare' },
  { note: 40, pad: 'snare', zone: 'rim' },
  { note: 41, pad: 'splash' },
  { note: 43, pad: 'tom3' },
  { note: 44, pad: 'hiHat', zone: 'foot' },
  { note: 45, pad: 'tom2' },
  { note: 46, pad: 'hiHat' },
  { note: 48, pad: 'tom1' },
  { note: 49, pad: 'crash1' },
  { note: 51, pad: 'ride' },
  { note: 53, pad: 'ride', zone: 'cup' },
  { note: 57, pad: 'crash2' },
];

/** Roughly what the core's `TrackKit` reads. */
export function fakeTrackKit(
  text: string,
  given?: readonly KitChange[],
): TrackKit {
  const [name, ...fields] = text.split(',').map((f) => f.trim());
  const ad5 = name === 'ad5';
  const written = fields.map((field): KitChange => {
    const [note, to] = field.split('=');
    if (to === '-') return { note: Number(note) };
    const [pad, zone] = to.split('.') as [Pad, Zone?];
    return { note: Number(note), pad, zone };
  });
  const zoned = (n: KitChange): KitChange =>
    n.pad ? { ...n, zone: n.zone ?? ZONES[n.pad][0] } : { note: n.note };
  const changes = (given ?? written).map(zoned);
  const same = (ad5 ? AD5 : GM).filter(
    (n) => !changes.some((c) => c.note === n.note),
  );
  const notes = [...same.map(zoned), ...changes];
  const hats = notes
    .filter((n) => n.pad === 'hiHat' && n.zone !== 'foot')
    .map((n) => n.note);
  const words = changes.map(
    (c) => `, ${c.note}=${c.pad ? `${c.pad}.${c.zone}` : '-'}`,
  );
  return {
    text: (ad5 ? 'ad5' : 'gm') + words.join(''),
    notes: notes.sort((a, b) => a.note - b.note),
    changes,
    openings: ad5
      ? []
      : (
          [
            [42, 0],
            [46, 1],
          ] as const
        ).filter(([n]) => hats.includes(n)),
  };
}

type Open = MidiEditClip & {
  notes: EditedNote[];
  /** What the hi-hat's hits were given, by id; not undone. */
  given: Map<number, number>;
  next: number;
  rev: number;
  saved: number;
  undo: EditedNote[][];
  redo: EditedNote[][];
};

export interface FakeMidiEdit extends MidiEditCommands {
  changes: MidiEdit[];
  opened: MidiEditClip[];
  closed: number[];
  /** The next save fails with this. */
  failNextSave(message: string): void;
}

export function createFakeMidiEdit(
  read: (blob: string) => Promise<BlobNotes>,
): FakeMidiEdit {
  const open = new Map<number, Open>();
  let last = 0;
  let files = 0;
  let failSave = '';
  const changes: MidiEdit[] = [];
  const opened: MidiEditClip[] = [];
  const closed: number[] = [];
  const of = (edit: number) => {
    const o = open.get(edit);
    if (!o) throw new Error('the clip is not open');
    return o;
  };
  /** How open the hi-hat is at a hit; undefined = not the hi-hat's. */
  const openingOf = (o: Open, [id, , , key]: EditedNote) => {
    if (o.kit === undefined) return undefined;
    const kit = fakeTrackKit(o.kit);
    const pad = kit.notes.find((n) => n.note === key);
    if (pad?.pad !== 'hiHat' || pad.zone === 'foot') return undefined;
    const own = kit.openings.find(([note]) => note === key);
    return own ? own[1] : (o.given.get(id) ?? 0);
  };
  const view = (edit: number, made: number[] = []): MidiEditView => {
    const o = of(edit);
    return {
      edit,
      rev: o.rev,
      notes: o.notes,
      open: o.notes.flatMap((n) => {
        const open = openingOf(o, n);
        return open === undefined ? [] : [[n[0], open] as const];
      }),
      made,
      undo: o.undo.length > 0,
      redo: o.redo.length > 0,
      unsaved: o.rev !== o.saved,
      recovered: false,
    };
  };
  return {
    kit: async (text, given) => fakeTrackKit(text, given),
    changes,
    opened,
    closed,
    failNextSave: (message) => {
      failSave = message;
    },
    open: async (clip) => {
      opened.push(clip);
      for (const [id, o] of open) {
        if (o.clip !== clip.clip || o.song !== clip.song) continue;
        if (o.blob === clip.blob) {
          Object.assign(o, { in: clip.in, len: clip.len, kit: clip.kit });
          return view(id);
        }
        open.delete(id);
      }
      const answer = await read(clip.blob);
      if ('waiting' in answer) return answer;
      last += 1;
      open.set(last, {
        ...clip,
        notes: answer.notes.map((n, i) => [i, ...n] as const),
        given: new Map(),
        next: answer.notes.length,
        rev: 0,
        saved: 0,
        undo: [],
        redo: [],
      });
      return view(last);
    },
    change: async (edit, change) => {
      changes.push(change);
      const o = of(edit);
      const before = o.notes;
      const made: number[] = [];
      if (change.op === 'undo' || change.op === 'redo') {
        const [from, to] =
          change.op === 'undo' ? [o.undo, o.redo] : [o.redo, o.undo];
        const next = from.pop();
        if (next) {
          to.push(before);
          o.notes = next;
          o.rev += 1;
        }
        return view(edit);
      }
      const chosen = (n: EditedNote) =>
        'ids' in change && change.ids.includes(n[0]);
      const range = { from: o.in, end: o.in + o.len };
      let next = before;
      let turned = false;
      if (change.op === 'add') {
        next = [
          ...before,
          ...change.notes.map((n) => {
            made.push(o.next);
            return [o.next++, n.at, n.len, n.key, n.velocity] as const;
          }),
        ];
      } else if (change.op === 'remove')
        next = before.filter((n) => !chosen(n));
      else if (change.op === 'velocity') {
        const values = new Map(change.values);
        next = before.map(([id, at, len, key, v]) => [
          id,
          at,
          len,
          key,
          values.get(id) ?? v,
        ]);
      } else if (change.op === 'keys') {
        const keys = new Map(change.values);
        const those = before.filter(([id]) => keys.has(id));
        const { ticks } = shiftOf(those, change.ticks, 0, range);
        next = before.map((n) => {
          const key = keys.get(n[0]);
          return key === undefined ? n : [n[0], n[1] + ticks, n[2], key, n[4]];
        });
      } else if (change.op === 'opening') {
        const values = new Map(change.values);
        next = before.map((n) => {
          const open = values.get(n[0]);
          const now = openingOf(o, n);
          if (open === undefined || now === undefined || now === open) return n;
          if (fakeTrackKit(o.kit!).openings.length > 0)
            return [n[0], n[1], n[2], open < 0.5 ? 42 : 46, n[4]];
          o.given.set(n[0], open);
          turned = true;
          return n;
        });
      } else if (change.op === 'quantize') {
        const { ids, grid, strength, swing, bars } = change;
        next = before.map((n) => {
          const [id, at, ...rest] = n;
          if (at < range.from || at >= range.end) return n;
          if (ids.length > 0 && !ids.includes(id)) return n;
          const bar = bars.findLast((b) => b <= at) ?? 0;
          const pair = grid * 2;
          const base = bar + Math.floor((at - bar) / pair) * pair;
          const line = [base, base + (pair * swing) / 100, base + pair]
            .filter((x) => x >= range.from && x < range.end)
            .reduce(
              (a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a),
              Infinity,
            );
          if (line === Infinity) return n;
          return [id, at + Math.round(((line - at) * strength) / 100), ...rest];
        });
      } else if (change.op === 'stretch')
        next = before.map((n) =>
          chosen(n) ? stretchOf(n, change.start, change.end, range) : n,
        );
      else if (change.op === 'move' || change.op === 'duplicate') {
        const those = before.filter(chosen);
        const by = shiftOf(those, change.ticks, change.keys, range);
        const moved = ([id, at, len, key, v]: EditedNote): EditedNote => [
          id,
          at + by.ticks,
          len,
          key + by.keys,
          v,
        ];
        if (change.op === 'move')
          next = before.map((n) => (chosen(n) ? moved(n) : n));
        else if (by.ticks !== 0 || by.keys !== 0)
          next = [
            ...before,
            ...those.map((n): EditedNote => {
              made.push(o.next);
              const [, ...rest] = moved(n);
              return [o.next++, ...rest];
            }),
          ];
      }
      if (turned || JSON.stringify(next) !== JSON.stringify(before)) {
        o.undo.push(before);
        o.redo = [];
        o.notes = [...next].sort((a, b) => a[1] - b[1] || a[3] - b[3]);
        o.rev += 1;
      }
      return view(edit, made);
    },
    save: async (edit) => {
      const o = of(edit);
      if (failSave) {
        const message = failSave;
        failSave = '';
        throw new Error(message);
      }
      if (o.rev === o.saved) return { blob: o.blob, rev: o.rev };
      files += 1;
      return {
        blob: `${files.toString(16).padStart(64, 'f')}.mid`,
        rev: o.rev,
      };
    },
    saved: async (edit, blob) => {
      const o = of(edit);
      o.blob = blob;
      o.saved = o.rev;
      return view(edit);
    },
    close: async (edit) => {
      closed.push(edit);
      open.delete(edit);
    },
  };
}
