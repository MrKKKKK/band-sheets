/**
 * Whether a keydown can only come from a hardware keyboard (#192). A
 * browser cannot tell whether a keyboard is connected, but an on-screen
 * keyboard only appears for a text field, so a character key pressed
 * outside one means a real keyboard. Space, Enter, arrows and Page keys do
 * not count: a page-turning foot pedal sends those.
 */
export type KeyLike = {
  key: string;
  isComposing?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target: EventTarget | null;
};

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function')
    return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return true;
  return (
    el.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
    ) !== null
  );
}

export function isHardwareKey(e: KeyLike): boolean {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return false;
  // One printable character, not a space.
  if ([...e.key].length !== 1 || e.key.trim() === '') return false;
  return !isEditableTarget(e.target);
}
