import { describe, expect, it } from 'vitest';
import {
  pyCanonicalJson,
  PyFloat,
  pyFloatRepr,
  pyJsonString,
  sha256Hex,
} from './pyjson';

const enc = (s: string) => new TextEncoder().encode(s);

describe('sha256Hex', () => {
  it('sha256 matches FIPS test vectors', () => {
    expect(sha256Hex(enc(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex(enc('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(
      sha256Hex(
        enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
      ),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256Hex(enc('a'.repeat(1000)))).toBe(
      '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3',
    );
  });
});

describe('Python JSON formatting', () => {
  it('pyFloatRepr follows repr(float)', () => {
    const cases: [number, string][] = [
      [1, '1.0'],
      [0, '0.0'],
      [-0, '-0.0'],
      [0.02, '0.02'],
      [32.7, '32.7'],
      [100, '100.0'],
      [0.0001, '0.0001'],
      [1e-5, '1e-05'],
      [1.5e-7, '1.5e-07'],
      [-2.5e-10, '-2.5e-10'],
      [1e16, '1e+16'],
      [1.2345e21, '1.2345e+21'],
      [123456789012345.6, '123456789012345.6'],
      [0.1 + 0.2, '0.30000000000000004'],
    ];
    for (const [x, s] of cases) expect(pyFloatRepr(x), String(x)).toBe(s);
  });

  it('pyJsonString escapes like ensure_ascii', () => {
    expect(pyJsonString('a"b\\c\n')).toBe('"a\\"b\\\\c\\n"');
    expect(pyJsonString('§3.1 和')).toBe('"\\u00a73.1 \\u548c"');
    expect(pyJsonString('\u007f\u0001')).toBe('"\\u007f\\u0001"');
    expect(pyJsonString('😀')).toBe('"\\ud83d\\ude00"');
  });

  it('pyCanonicalJson sorts keys, writes integral numbers as ints and PyFloat as floats', () => {
    expect(
      pyCanonicalJson({ b: 1, a: [true, null, 'x', 0.5, new PyFloat(2)] }),
    ).toBe('{"a":[true,null,"x",0.5,2.0],"b":1}');
  });
});
