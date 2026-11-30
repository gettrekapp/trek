// scripts/simKeymap.test.mjs — KeyboardEvent.code → USB HID keyboard-page usage (S2 input).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { usageFor } from '../plugins/sim/client/keymap.ts'

test('letters, digits', () => {
  for (let i = 0; i < 26; i++) assert.equal(usageFor('Key' + String.fromCharCode(65 + i)), 0x04 + i)
  for (let d = 1; d <= 9; d++) assert.equal(usageFor('Digit' + d), 0x1e + d - 1)
  assert.equal(usageFor('Digit0'), 0x27)
})

test('function keys', () => {
  for (let n = 1; n <= 12; n++) assert.equal(usageFor('F' + n), 0x3a + n - 1)
})

test('named keys', () => {
  const table = {
    Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
    BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
    Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c, End: 0x4d,
    PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
    ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
    ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7, IntlBackslash: 0x64,
  }
  for (const [code, usage] of Object.entries(table)) assert.equal(usageFor(code), usage, code)
})

test('unknown codes are null', () => {
  for (const c of ['', 'Key', 'KeyAA', 'Digit10', 'F13', 'F0', 'NumpadEnter', 'Unidentified', 'Lang1', 'keya'])
    assert.equal(usageFor(c), null, c)
})
