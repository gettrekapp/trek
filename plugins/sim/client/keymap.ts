// KeyboardEvent.code (layout-independent physical key) → USB HID keyboard-page usage.
const NAMED: Record<string, number> = {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
  BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
  Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c, End: 0x4d,
  PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52, IntlBackslash: 0x64,
  ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
  ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
}

export function usageFor(code: string): number | null {
  const named = NAMED[code]
  if (named !== undefined) return named
  let m = /^Key([A-Z])$/.exec(code)
  if (m) return 0x04 + (m[1].charCodeAt(0) - 65)
  m = /^Digit([0-9])$/.exec(code)
  if (m) return m[1] === '0' ? 0x27 : 0x1e + Number(m[1]) - 1
  m = /^F([1-9]|1[0-2])$/.exec(code)
  if (m) return 0x3a + Number(m[1]) - 1
  return null
}
