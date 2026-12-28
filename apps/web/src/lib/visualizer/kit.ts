/**
 * The drum kit seen from above (#315; canvas 「ICE デスクトップUI案」 ›
 * MIDI ビジュアライザー, style B): where each pad is and its colour, in a
 * 900 × 640 picture.
 */
import type { MessageKey } from '../i18n/i18n';
import type { Pad, Zone } from './visualizer';

export const KIT_WIDTH = 900;
export const KIT_HEIGHT = 640;

/** A pad's middle and radius (the kick: half its height). */
export interface Place {
  x: number;
  y: number;
  r: number;
}

/** The kick's width against its height. */
export const KICK_SHAPE = 0.7277;

export type KitLayout = Record<Pad, Place>;

/** A right-handed kit. */
export const DEFAULT_LAYOUT: KitLayout = {
  kick: { x: 449.5, y: 450, r: 101 },
  snare: { x: 318, y: 455, r: 60 },
  tom1: { x: 385, y: 318, r: 46 },
  tom2: { x: 518, y: 312, r: 50 },
  tom3: { x: 640, y: 470, r: 70 },
  hiHat: { x: 180, y: 405, r: 66 },
  crash1: { x: 225, y: 215, r: 84 },
  crash2: { x: 688, y: 198, r: 80 },
  ride: { x: 792, y: 392, r: 86 },
  splash: { x: 458, y: 170, r: 50 },
  china: { x: 838, y: 225, r: 55 },
};

/** Drawn in this order: the kick lies under everything. */
export const PADS: readonly Pad[] = [
  'kick',
  'tom3',
  'snare',
  'tom1',
  'tom2',
  'hiHat',
  'ride',
  'crash1',
  'crash2',
  'splash',
  'china',
];

export const PAD_COLORS: Record<Pad, string> = {
  kick: '#ff6b6b',
  snare: '#ffd166',
  tom1: '#ff9f43',
  tom2: '#ff9f43',
  tom3: '#ff9f43',
  hiHat: '#c3a6ff',
  crash1: '#f2f4f8',
  crash2: '#f2f4f8',
  ride: '#7ee0ff',
  splash: '#ffe28a',
  china: '#ff9ad5',
};

export const PAD_NAMES: Record<Pad, MessageKey> = {
  kick: 'visualizer.pad.kick',
  snare: 'visualizer.pad.snare',
  tom1: 'visualizer.pad.tom1',
  tom2: 'visualizer.pad.tom2',
  tom3: 'visualizer.pad.tom3',
  hiHat: 'visualizer.pad.hiHat',
  crash1: 'visualizer.pad.crash1',
  crash2: 'visualizer.pad.crash2',
  ride: 'visualizer.pad.ride',
  splash: 'visualizer.pad.splash',
  china: 'visualizer.pad.china',
};

/** As a person looks for them. */
export const PADS_IN_ORDER: readonly Pad[] = [
  'kick',
  'snare',
  'tom1',
  'tom2',
  'tom3',
  'hiHat',
  'crash1',
  'crash2',
  'ride',
  'splash',
  'china',
];

const DRUM: readonly Zone[] = ['head', 'rim'];
const CYMBAL: readonly Zone[] = ['bow', 'edge', 'cup'];
/** What a pad can tell apart, the usual one first (as the core's `zones`). */
export const ZONES: Record<Pad, readonly Zone[]> = {
  kick: ['head'],
  snare: ['head', 'rim', 'sideStick'],
  tom1: DRUM,
  tom2: DRUM,
  tom3: DRUM,
  hiHat: ['bow', 'edge', 'foot'],
  crash1: CYMBAL,
  crash2: CYMBAL,
  ride: CYMBAL,
  splash: CYMBAL,
  china: CYMBAL,
};

export const ZONE_NAMES: Record<Zone, MessageKey> = {
  head: 'visualizer.zone.head',
  rim: 'visualizer.zone.rim',
  sideStick: 'visualizer.zone.sideStick',
  bow: 'visualizer.zone.bow',
  edge: 'visualizer.zone.edge',
  cup: 'visualizer.zone.cup',
  foot: 'visualizer.zone.foot',
};

const CYMBALS: ReadonlySet<Pad> = new Set<Pad>([
  'hiHat',
  'crash1',
  'crash2',
  'ride',
  'splash',
  'china',
]);

export function isCymbal(pad: Pad): boolean {
  return CYMBALS.has(pad);
}
