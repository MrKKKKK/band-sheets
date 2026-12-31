import { describe, expect, it } from 'vitest';
import {
  controlPorts,
  portForNewTrack,
  soundOfPort,
  trackMidiFor,
} from './trackMidi';

const kept = [
  { song: 's1', track: 'm1', device: 'aD5' },
  { song: 's2', track: 'm1', device: 'UM-ONE' },
  { song: 's2', track: 'm2', device: 'away' },
];

describe('the MIDI port of a track (D11)', () => {
  it('is the one kept for the song and track', () => {
    expect(trackMidiFor(kept, 's2', 'm1')?.device).toBe('UM-ONE');
    expect(trackMidiFor(kept, 's1', 'm2')).toBeNull();
    expect(trackMidiFor(undefined, 's1', 'm1')).toBeNull();
  });

  it('begins with the one chosen last that is there, never a control', () => {
    const ports = ['nanoKONTROL2', 'aD5', 'UM-ONE'];
    expect(portForNewTrack(ports, ['nanoKONTROL2'], kept)).toBe('UM-ONE');
    expect(portForNewTrack(ports, ['nanoKONTROL2'])).toBe('aD5');
    expect(portForNewTrack(ports, ['UM-ONE'], kept)).toBe('aD5');
    expect(portForNewTrack(['nanoKONTROL2'], ['nanoKONTROL2'])).toBeNull();
  });

  it('knows the controls’ ports and a drum kit by its name', () => {
    const trigger = { kind: 'cc', number: 1, channel: 1 } as const;
    const mappings = [
      { action: 'a', trigger, device: 'nano' },
      { action: 'b', trigger, device: 'nano' },
      { action: 'c', trigger },
    ];
    expect(controlPorts({ version: 1, mappings })).toEqual(['nano']);
    expect(soundOfPort('ATV aD5')).toBe('drums');
    expect(soundOfPort('UM-ONE')).toBe('chords');
    expect(soundOfPort(null)).toBe('chords');
  });
});
