import { describe, expect, it } from 'vitest';
import {
  AnalysisInputError,
  MIN_INPUT_SEC,
  validateInput,
  type InputErrorCode,
} from './input';

const SR = 22050;

function codeOf(y: Float32Array): InputErrorCode {
  try {
    validateInput(y, SR);
  } catch (e) {
    if (e instanceof AnalysisInputError) return e.code;
    throw e;
  }
  throw new Error('no AnalysisInputError thrown');
}

const filled = (sec: number, v: number) =>
  new Float32Array(Math.round(sec * SR)).fill(v);

describe('validateInput (never an odd result from a broken input)', () => {
  it('empty', () => expect(codeOf(new Float32Array(0))).toBe('empty'));

  it('0.1 s and just under the minimum are too short', () => {
    expect(codeOf(filled(0.1, 0.1))).toBe('too-short');
    expect(codeOf(filled(MIN_INPUT_SEC - 0.01, 0.1))).toBe('too-short');
  });

  it('silence (all zero) and denormals only', () => {
    expect(codeOf(filled(10, 0))).toBe('silent');
    expect(codeOf(filled(10, 1e-40))).toBe('silent');
    expect(new Float32Array([1e-40])[0]).toBeGreaterThan(0); // really a float32 denormal, not 0
  });

  it('effectively silent: at most one 16-bit LSB', () => {
    const y = filled(3, 0);
    for (let i = 0; i < y.length; i += 7) y[i] = (i % 2 ? 1 : -1) * 2 ** -15;
    expect(codeOf(y)).toBe('silent');
  });

  it('NaN / +-Infinity anywhere, before too-short / silent (the file is broken)', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const y = filled(4, 0.1);
      y[12345] = bad;
      expect(codeOf(y)).toBe('non-finite');
    }
    expect(codeOf(new Float32Array([0, NaN]))).toBe('non-finite');
  });

  it('uses the given rate and accepts a loud enough second', () => {
    expect(() => validateInput(new Float32Array(44100), 44100)).toThrow(/無音/);
    expect(() =>
      validateInput(new Float32Array(44099).fill(0.1), 44100),
    ).toThrow(/短すぎ/);
    expect(() =>
      validateInput(new Float32Array(44100).fill(0.1), 44100),
    ).not.toThrow();
  });
});
