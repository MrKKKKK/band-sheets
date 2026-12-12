/**
 * Input validation every analyzer runs first (spike 3 T19, user decision 2026-10-17 option a: reject instead of
 * returning odd results). validateInput() -> AnalysisInputError with a code and a Japanese message for the user:
 *   empty       0 samples
 *   too-short   < MIN_INPUT_SEC (1 s)
 *   non-finite  any NaN / +-Infinity sample
 *   silent      max |y| <= SILENCE_PEAK (2^-15 = one 16-bit LSB, about -90 dBFS; covers all-zero and denormals)
 * Kept from the chords analyzer when it left the app (#196); the humming analyzer uses it.
 * No network: this module only computes.
 */
export const MIN_INPUT_SEC = 1.0;
export const SILENCE_PEAK = 2 ** -15;

export type InputErrorCode = 'empty' | 'too-short' | 'non-finite' | 'silent';

/** A rejected input: `code` for programs, `message` (Japanese) to show the user. */
export class AnalysisInputError extends Error {
  readonly code: InputErrorCode;
  constructor(code: InputErrorCode, message: string) {
    super(message);
    this.name = 'AnalysisInputError';
    this.code = code;
  }
}

/** Throws AnalysisInputError unless `y` (mono, at `sr`) can be analysed. One pass over the samples. */
export function validateInput(y: Float32Array, sr: number): void {
  const n = y.length;
  if (n === 0)
    throw new AnalysisInputError(
      'empty',
      '音声が空です（長さ 0）。音の入ったファイルを選んでください。',
    );
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = y[i];
    if (!Number.isFinite(v)) {
      throw new AnalysisInputError(
        'non-finite',
        `音声に壊れた値（NaN または無限大）が含まれています（${(i / sr).toFixed(2)} 秒の位置）。ファイルが壊れていないか確かめてください。`,
      );
    }
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  const sec = n / sr;
  if (sec < MIN_INPUT_SEC) {
    throw new AnalysisInputError(
      'too-short',
      `音声が短すぎます（${sec.toFixed(2)} 秒）。解析には ${MIN_INPUT_SEC} 秒以上の音声が必要です。`,
    );
  }
  if (peak <= SILENCE_PEAK) {
    throw new AnalysisInputError(
      'silent',
      '音声が無音です（いちばん大きい音でも約 -90 dBFS 以下）。音の入ったファイルを選んでください。',
    );
  }
}
