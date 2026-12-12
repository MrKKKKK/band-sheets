import { describe, expect, it } from 'vitest';
import { isHardwareKey } from './hardwareKeyboard';

const on = (html: string, selector: string) => {
  document.body.innerHTML = html;
  return document.querySelector(selector);
};

describe('isHardwareKey', () => {
  it('a character key outside a text field is a hardware keyboard', () => {
    const target = on('<div tabindex="0"><span>x</span></div>', 'span');
    expect(isHardwareKey({ key: 'a', target })).toBe(true);
    expect(isHardwareKey({ key: '4', target })).toBe(true);
    expect(isHardwareKey({ key: '.', target })).toBe(true);
    expect(isHardwareKey({ key: 'a', target: document.body })).toBe(true);
  });

  it('keys a foot pedal sends do not count', () => {
    for (const key of [
      ' ',
      'Enter',
      'PageDown',
      'PageUp',
      'ArrowRight',
      'ArrowDown',
      'Escape',
      'Shift',
      'Unidentified',
      'Process',
    ]) {
      expect(isHardwareKey({ key, target: document.body }), key).toBe(false);
    }
  });

  it('typing in a text field may be the on-screen keyboard', () => {
    expect(isHardwareKey({ key: 'a', target: on('<input>', 'input') })).toBe(
      false,
    );
    expect(
      isHardwareKey({
        key: 'a',
        target: on('<textarea></textarea>', 'textarea'),
      }),
    ).toBe(false);
    expect(
      isHardwareKey({
        key: 'a',
        target: on('<div contenteditable="true"><b>x</b></div>', 'b'),
      }),
    ).toBe(false);
  });

  it('IME composition and shortcuts do not count', () => {
    expect(
      isHardwareKey({ key: 'a', isComposing: true, target: document.body }),
    ).toBe(false);
    expect(
      isHardwareKey({ key: 's', ctrlKey: true, target: document.body }),
    ).toBe(false);
    expect(
      isHardwareKey({ key: 's', metaKey: true, target: document.body }),
    ).toBe(false);
  });
});
