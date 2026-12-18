/** Shared quick-key Ctrl modifier logic for the toolbar keys and the
 * soft-keyboard (IME) onData path in useTerminal. */

/** How long a sticky Ctrl stays applicable after being tapped: IME
 * composition can lag the tap by a beat, but a stale modifier must not
 * hijack later typing. */
export const STICKY_CTRL_FRESH_MS = 2000

/** Apply a sticky Ctrl to a single-character key: letters map to the
 * matching control character (A→\x01 … Z→\x1a), everything else passes
 * through unchanged. Any single-character key consumes the sticky. */
export function applyCtrlModifier(
  input: string,
  ctrlActive: boolean
): { output: string; consumeCtrl: boolean } {
  if (!ctrlActive || input.length !== 1) {
    return { output: input, consumeCtrl: false }
  }
  const code = input.toUpperCase().charCodeAt(0)
  if (code >= 65 && code <= 90) {
    return { output: String.fromCharCode(code - 64), consumeCtrl: true }
  }
  // Non-letter characters pass through unchanged but consume ctrl
  return { output: input, consumeCtrl: true }
}
