/** Ctrl+S (or ⌘S), not during an IME composition. */
export function isSaveShortcut(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  return e.code === 'KeyS' || e.key === 's' || e.key === 'S';
}
