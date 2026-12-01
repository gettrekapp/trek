// scripts/simInputController.test.mjs — the Simulator column's event → input message logic (S2 input): pointer
// down/move/up with moves coalesced per animation frame, the wheel swipe, keys (repeat, Escape, modifiers, the shortcut
// combo rule per platform, IME, blur), paste, not-live, rotateNext, currentOrientation and pictureMatches.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInputHandlers, currentOrientation, INITIAL_ROTATE, pictureMatches, rotateNext, shapeOf } from '../plugins/sim/client/inputController.ts'
import { MAX_TEXT } from '../plugins/sim/shared/input.ts'

function setup({ mac = true, enabled = true } = {}) {
  const sent = []
  let nextId = 1
  const frames = new Map()
  const timers = new Map()
  const h = createInputHandlers({
    send: (m) => sent.push(m),
    raf: (fn) => { const id = nextId++; frames.set(id, fn); return id },
    cancelRaf: (id) => { frames.delete(id) },
    setTimeout: (fn) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimeout: (id) => { timers.delete(id) },
    mac
  })
  h.setEnabled(enabled)
  const flushFrame = () => { const fs = [...frames.values()]; frames.clear(); for (const f of fs) f() }
  const fireTimers = () => { const ts = [...timers.values()]; timers.clear(); for (const f of ts) f() }
  return { h, sent, frames, timers, flushFrame, fireTimers }
}

const touch = (phase, x, y) => ({ t: 'touch', phase, x, y })
const key = (dir, usage) => ({ t: 'key', dir, usage })

test('pointer: down → touch down; moves wait for the animation frame (latest wins); up → touch up', () => {
  const t = setup()
  assert.equal(t.h.pointerDown({ x: 0.1, y: 0.2 }), true)
  assert.deepEqual(t.sent, [touch('down', 0.1, 0.2)])
  assert.equal(t.h.pointerActive(), true)
  t.h.pointerMove({ x: 0.2, y: 0.3 })
  t.h.pointerMove({ x: 0.3, y: 0.4 })
  assert.equal(t.sent.length, 1, 'moves wait for the frame')
  assert.equal(t.frames.size, 1, 'one frame requested')
  t.flushFrame()
  assert.deepEqual(t.sent.at(-1), touch('move', 0.3, 0.4))
  t.flushFrame()
  assert.equal(t.sent.length, 2, 'nothing new, nothing sent')
  t.h.pointerMove({ x: 0.5, y: 0.5 })
  t.h.pointerUp({ x: 0.6, y: 0.7 })
  assert.deepEqual(t.sent.at(-1), touch('up', 0.6, 0.7))
  assert.equal(t.frames.size, 0, 'the pending move is dropped by the up')
  assert.equal(t.h.pointerActive(), false)
  assert.equal(t.sent.length, 3)
})

test('pointer: a down outside the picture (null) is ignored, and so are moves and ups without a down', () => {
  const t = setup()
  assert.equal(t.h.pointerDown(null), false)
  t.h.pointerMove({ x: 0.5, y: 0.5 })
  t.h.pointerUp({ x: 0.5, y: 0.5 })
  t.flushFrame()
  assert.deepEqual(t.sent, [])
})

test('pointer: cancel / lost capture → up at the last point; a second up does nothing', () => {
  const t = setup()
  t.h.pointerDown({ x: 0.1, y: 0.1 })
  t.h.pointerMove({ x: 0.4, y: 0.4 })
  t.h.pointerUp() // pointercancel: no point
  assert.deepEqual(t.sent.at(-1), touch('up', 0.4, 0.4))
  t.h.pointerUp()
  assert.equal(t.sent.filter((m) => m.phase === 'up').length, 1)
})

test('pointer: a second down while one is active is ignored', () => {
  const t = setup()
  t.h.pointerDown({ x: 0.1, y: 0.1 })
  assert.equal(t.h.pointerDown({ x: 0.9, y: 0.9 }), false)
  assert.equal(t.sent.length, 1)
})

test('wheel: down at the point, moves by the deltas, up after idle; a real pointer down ends it first', () => {
  const t = setup()
  t.h.wheel({ x: 0.5, y: 0.5 }, 0, 100, { width: 200, height: 400 })
  assert.deepEqual(t.sent, [touch('down', 0.5, 0.5), touch('move', 0.5, 0.25)])
  t.h.pointerDown({ x: 0.2, y: 0.2 })
  assert.deepEqual(t.sent.slice(2), [touch('up', 0.5, 0.25), touch('down', 0.2, 0.2)])
  // while a finger is down, the wheel is ignored
  t.h.wheel({ x: 0.5, y: 0.5 }, 0, 100, { width: 200, height: 400 })
  assert.equal(t.sent.length, 4)
  t.h.pointerUp({ x: 0.2, y: 0.2 })
  t.h.wheel({ x: 0.5, y: 0.5 }, 0, 40, { width: 200, height: 400 })
  t.fireTimers()
  assert.deepEqual(t.sent.at(-1), touch('up', 0.5, 0.4))
  // outside the picture: no swipe starts; one under way goes on
  const n = t.sent.length
  t.h.wheel(null, 0, 40, { width: 200, height: 400 })
  assert.equal(t.sent.length, n)
  t.h.wheel({ x: 0.5, y: 0.5 }, 0, 0, { width: 200, height: 400 })
  t.h.wheel(null, 0, 40, { width: 200, height: 400 })
  assert.deepEqual(t.sent.at(-1), touch('move', 0.5, 0.4))
})

const k = (code, extra = {}) => ({ code, repeat: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...extra })

test('keys: down/up with HID usages; unknown keys and ups without a down ignored', () => {
  const t = setup()
  assert.equal(t.h.keyDown(k('KeyA')), 'handled')
  assert.equal(t.h.keyUp(k('KeyA')), 'handled')
  assert.deepEqual(t.sent, [key('down', 0x04), key('up', 0x04)])
  assert.equal(t.h.keyDown(k('NumpadMultiply')), 'ignored')
  assert.equal(t.h.keyUp(k('NumpadMultiply')), 'ignored')
  assert.equal(t.h.keyUp(k('KeyB')), 'ignored', 'an up without a down is not sent')
  assert.equal(t.h.keyDown(k('KeyB', { repeat: true })), 'ignored', 'a repeat of a key never taken')
  assert.equal(t.h.keyDown(k('Tab')), 'handled', 'Tab goes to the simulator')
  assert.deepEqual(t.sent.at(-1), key('down', 0x2b))
})

test('keys: Escape is not sent (the column blurs), live or not', () => {
  const t = setup()
  assert.equal(t.h.keyDown(k('Escape')), 'escape')
  assert.equal(t.h.keyUp(k('Escape')), 'ignored')
  const off = setup({ enabled: false })
  assert.equal(off.h.keyDown(k('Escape')), 'escape')
  assert.deepEqual([...t.sent, ...off.sent], [])
})

test('keys: an IME composing (isComposing / keyCode 229) is left alone', () => {
  const t = setup()
  assert.equal(t.h.keyDown(k('KeyA', { isComposing: true })), 'ignored')
  assert.equal(t.h.keyDown(k('KeyA', { keyCode: 229 })), 'ignored')
  assert.deepEqual(t.sent, [])
})

test('modifiers alone are not sent; Shift goes down right before the key and up when released', () => {
  const t = setup()
  assert.equal(t.h.keyDown(k('ShiftLeft', { shiftKey: true })), 'handled')
  assert.deepEqual(t.sent, [], 'not sent on its own')
  t.h.keyDown(k('KeyQ', { shiftKey: true }))
  assert.deepEqual(t.sent, [key('down', 0xe1), key('down', 0x14)])
  t.h.keyDown(k('KeyW', { shiftKey: true }))
  assert.deepEqual(t.sent.at(-1), key('down', 0x1a), 'Shift is already down: not again')
  t.h.keyUp(k('KeyQ', { shiftKey: true }))
  t.h.keyUp(k('KeyW', { shiftKey: true }))
  assert.equal(t.h.keyUp(k('ShiftLeft')), 'handled')
  assert.deepEqual(t.sent.slice(3), [key('up', 0x14), key('up', 0x1a), key('up', 0xe1)])
  // Shift tapped alone: nothing at all
  const u = setup()
  u.h.keyDown(k('ShiftRight', { shiftKey: true }))
  u.h.keyUp(k('ShiftRight'))
  assert.deepEqual(u.sent, [])
})

test('modifiers: the right-hand key is sent as itself; a flag without its keydown uses the left one', () => {
  const t = setup()
  t.h.keyDown(k('AltRight', { altKey: true }))
  t.h.keyDown(k('KeyE', { altKey: true }))
  assert.deepEqual(t.sent, [key('down', 0xe6), key('down', 0x08)])
  const u = setup()
  u.h.keyDown(k('KeyE', { shiftKey: true })) // Shift went down before the canvas had focus
  assert.deepEqual(u.sent, [key('down', 0xe1), key('down', 0x08)])
  // released outside the window: the next key brings the device's Shift up first
  u.h.keyUp(k('KeyE'))
  u.h.keyDown(k('KeyF'))
  assert.deepEqual(u.sent.slice(2), [key('up', 0x08), key('up', 0xe1), key('down', 0x09)])
})

test('macOS: Cmd+A/C/X/Z are one Cmd combo on the device; other Cmd combos (and Cmd+V) are left to Trek', () => {
  const t = setup({ mac: true })
  assert.equal(t.h.keyDown(k('MetaLeft', { metaKey: true })), 'ignored', "Cmd's own down is left alone")
  assert.equal(t.h.keyDown(k('KeyC', { metaKey: true })), 'handled')
  assert.deepEqual(t.sent, [key('down', 0xe3), key('down', 0x06), key('up', 0x06), key('up', 0xe3)])
  assert.equal(t.h.keyDown(k('KeyC', { metaKey: true, repeat: true })), 'handled', 'its repeat is swallowed')
  assert.equal(t.h.keyUp(k('KeyC', { metaKey: true })), 'ignored', 'its up sends nothing')
  for (const code of ['KeyW', 'KeyT', 'KeyN', 'KeyO', 'KeyJ', 'KeyQ', 'Comma', 'KeyV', 'Digit1']) {
    assert.equal(t.h.keyDown(k(code, { metaKey: true })), 'ignored', code)
    assert.equal(t.h.keyUp(k(code, { metaKey: true })), 'ignored', code)
  }
  t.h.keyUp(k('MetaLeft'))
  assert.equal(t.sent.length, 4, 'Cmd never held on the device')
  // Cmd+Shift+Z: Shift goes down first and stays until released
  const u = setup({ mac: true })
  u.h.keyDown(k('ShiftLeft', { shiftKey: true, metaKey: true }))
  u.h.keyDown(k('KeyZ', { shiftKey: true, metaKey: true }))
  assert.deepEqual(u.sent, [key('down', 0xe1), key('down', 0xe3), key('down', 0x1d), key('up', 0x1d), key('up', 0xe3)])
  // Control on macOS is an ordinary modifier: sent with the key
  const v = setup({ mac: true })
  v.h.keyDown(k('ControlLeft', { ctrlKey: true }))
  assert.equal(v.h.keyDown(k('KeyW', { ctrlKey: true })), 'handled')
  assert.deepEqual(v.sent, [key('down', 0xe0), key('down', 0x1a)])
})

test('Windows/Linux: Control is the shortcut modifier (combo sends Cmd); Control+W is left to Trek', () => {
  const t = setup({ mac: false })
  assert.equal(t.h.keyDown(k('ControlLeft', { ctrlKey: true })), 'ignored')
  assert.equal(t.h.keyDown(k('KeyA', { ctrlKey: true })), 'handled')
  assert.deepEqual(t.sent, [key('down', 0xe3), key('down', 0x04), key('up', 0x04), key('up', 0xe3)])
  assert.equal(t.h.keyDown(k('KeyW', { ctrlKey: true })), 'ignored')
  assert.equal(t.h.keyDown(k('KeyV', { ctrlKey: true })), 'ignored')
  assert.equal(t.sent.length, 4)
  // Meta (the Windows key) is not the shortcut there: a plain key goes through
  assert.equal(t.h.keyDown(k('KeyW', { metaKey: true })), 'handled')
})

test('blur releases everything down on the device, once', () => {
  const t = setup()
  t.h.keyDown(k('ShiftLeft', { shiftKey: true }))
  t.h.keyDown(k('KeyQ', { shiftKey: true }))
  t.h.blur()
  assert.deepEqual(t.sent.slice(2), [key('up', 0xe1), key('up', 0x14)])
  t.h.blur()
  assert.equal(t.sent.length, 4)
  assert.equal(t.h.keyUp(k('KeyQ')), 'ignored')
  assert.equal(t.h.keyUp(k('ShiftLeft')), 'ignored')
})

test('paste: text truncated to MAX_TEXT; empty skipped; modifiers down on the device go up first', () => {
  const t = setup()
  assert.equal(t.h.paste(''), false)
  assert.equal(t.h.paste('hi'), true)
  assert.equal(t.h.paste('x'.repeat(MAX_TEXT + 10)), true)
  assert.deepEqual(t.sent[0], { t: 'text', text: 'hi' })
  assert.equal(t.sent[1].text.length, MAX_TEXT)
  assert.equal(t.sent.length, 2)
  const u = setup()
  u.h.keyDown(k('KeyA', { shiftKey: true }))
  u.h.paste('yo')
  assert.deepEqual(u.sent.slice(2), [key('up', 0xe1), { t: 'text', text: 'yo' }])
  // still held here: the next key brings it down again
  u.h.keyUp(k('KeyA', { shiftKey: true }))
  u.h.keyDown(k('KeyB', { shiftKey: true }))
  assert.deepEqual(u.sent.slice(5), [key('down', 0xe1), key('down', 0x05)])
})

test('not live: keys, paste, pointer and wheel are ignored; going not-live releases keys and the finger', () => {
  const off = setup({ enabled: false })
  assert.equal(off.h.keyDown(k('KeyA')), 'ignored')
  assert.equal(off.h.keyDown(k('ShiftLeft', { shiftKey: true })), 'ignored')
  assert.equal(off.h.paste('x'), false)
  assert.equal(off.h.pointerDown({ x: 0.5, y: 0.5 }), false)
  off.h.wheel({ x: 0.5, y: 0.5 }, 0, 10, { width: 100, height: 100 })
  assert.deepEqual(off.sent, [])
  const t = setup()
  t.h.keyDown(k('KeyA'))
  t.h.pointerDown({ x: 0.1, y: 0.1 })
  t.h.setEnabled(false)
  assert.deepEqual(t.sent.slice(2), [touch('up', 0.1, 0.1), key('up', 0x04)])
  assert.equal(t.h.pointerActive(), false)
  t.h.setEnabled(false)
  assert.equal(t.sent.length, 4)
})

test('pointer move without the primary button down → up there', () => {
  const t = setup()
  t.h.pointerDown({ x: 0.1, y: 0.1 })
  t.h.pointerMove({ x: 0.2, y: 0.2 }, 1)
  t.h.pointerMove({ x: 0.3, y: 0.3 }, 0)
  assert.deepEqual(t.sent.slice(1), [touch('up', 0.3, 0.3)])
  assert.equal(t.frames.size, 0)
  assert.equal(t.h.pointerActive(), false)
})

test('dispose: lifts the finger, the wheel swipe and the keys; cancels the frame', () => {
  const t = setup()
  t.h.keyDown(k('KeyA'))
  t.h.pointerDown({ x: 0.1, y: 0.1 })
  t.h.pointerMove({ x: 0.2, y: 0.2 })
  t.h.dispose()
  assert.equal(t.frames.size, 0)
  assert.deepEqual(t.sent.slice(2), [touch('up', 0.2, 0.2), key('up', 0x04)], 'up at the latest point')
  const w = setup()
  w.h.wheel({ x: 0.5, y: 0.5 }, 0, 0, { width: 100, height: 100 })
  w.h.dispose()
  assert.equal(w.timers.size, 0)
  assert.deepEqual(w.sent.at(-1), touch('up', 0.5, 0.5))
})

test('rotateNext: portrait ↔ landscapeLeft; Shift goes to landscapeRight (and back to portrait)', () => {
  assert.equal(rotateNext('portrait', false), 'landscapeLeft')
  assert.equal(rotateNext('landscapeLeft', false), 'portrait')
  assert.equal(rotateNext('landscapeRight', false), 'portrait')
  assert.equal(rotateNext('portraitUpsideDown', false), 'landscapeLeft')
  assert.equal(rotateNext('portrait', true), 'landscapeRight')
  assert.equal(rotateNext('landscapeLeft', true), 'landscapeRight')
  assert.equal(rotateNext('landscapeRight', true), 'portrait')
})

test('currentOrientation: the stored one unless a picture of the other shape arrived since the request', () => {
  const P = { width: 590, height: 1278 }, L = { width: 1278, height: 590 }
  // nothing asked yet: the picture decides
  assert.equal(currentOrientation(INITIAL_ROTATE, P), 'portrait')
  assert.equal(currentOrientation(INITIAL_ROTATE, L), 'landscapeLeft')
  // asked from portrait, the picture turned: as asked
  assert.equal(currentOrientation({ to: 'landscapeRight', shapeAtRequest: 'portrait' }, L), 'landscapeRight')
  // asked from portrait, a portrait-only screen didn't turn: still as asked (the device turned)
  assert.equal(currentOrientation({ to: 'landscapeLeft', shapeAtRequest: 'portrait' }, P), 'landscapeLeft')
  // turned back to portrait elsewhere after the picture had turned: the shape decides
  assert.equal(currentOrientation({ to: 'landscapeLeft', shapeAtRequest: 'landscape' }, P), 'portrait')
  assert.equal(currentOrientation({ to: 'portrait', shapeAtRequest: 'portrait' }, L), 'landscapeLeft')
  assert.equal(currentOrientation({ to: 'portraitUpsideDown', shapeAtRequest: 'landscape' }, P), 'portraitUpsideDown')
  assert.equal(currentOrientation({ to: 'landscapeLeft', shapeAtRequest: null }, null), 'landscapeLeft')
})

test('Rotate on a portrait-only screen alternates (no resize comes): landscapeLeft, portrait, landscapeLeft', () => {
  const P = { width: 590, height: 1278 }
  let last = INITIAL_ROTATE
  const seq = []
  for (let i = 0; i < 3; i++) {
    const to = rotateNext(currentOrientation(last, P), false)
    last = { to, shapeAtRequest: shapeOf(P) }
    seq.push(to)
  }
  assert.deepEqual(seq, ['landscapeLeft', 'portrait', 'landscapeLeft'])
  assert.equal(shapeOf({ width: 10, height: 10 }), null)
  assert.equal(shapeOf(null), null)
})

test('pictureMatches: same size (a little slack); the other shape or a different size does not', () => {
  assert.equal(pictureMatches({ width: 590, height: 1278 }, { width: 590, height: 1278 }), true)
  assert.equal(pictureMatches({ width: 590, height: 1280 }, { width: 590, height: 1278 }), true)
  assert.equal(pictureMatches({ width: 590, height: 1278 }, { width: 1278, height: 590 }), false)
  assert.equal(pictureMatches({ width: 300, height: 150 }, { width: 590, height: 1278 }), false)
  assert.equal(pictureMatches({ width: 800, height: 1278 }, { width: 590, height: 1278 }), false)
})

test('macOS: after Cmd+A the next plain A is typed (no keyup comes for a letter released under Cmd)', () => {
  const t = setup({ mac: true })
  t.h.keyDown(k('MetaLeft', { metaKey: true }))
  t.h.keyDown(k('KeyA', { metaKey: true }))
  assert.equal(t.h.keyDown(k('KeyA', { metaKey: true, repeat: true })), 'handled', 'a combo repeat is swallowed')
  t.h.keyUp(k('MetaLeft'))
  // (no keyup for A)
  assert.equal(t.h.keyDown(k('KeyA')), 'handled')
  assert.deepEqual(t.sent.slice(4), [key('down', 0x04)])
})

test('macOS: a letter held when Cmd goes down is released on the device then', () => {
  const t = setup({ mac: true })
  t.h.keyDown(k('KeyJ'))
  t.h.keyDown(k('MetaLeft', { metaKey: true }))
  assert.deepEqual(t.sent, [key('down', 0x0d), key('up', 0x0d)])
  t.h.keyUp(k('MetaLeft'))
  assert.equal(t.h.keyUp(k('KeyJ')), 'ignored', 'already up')
  assert.equal(t.h.keyDown(k('KeyJ')), 'handled', 'and typed again on the next press')
  assert.deepEqual(t.sent.at(-1), key('down', 0x0d))
})

test('a modifier sent as its left usage for a right-hand flag is released when the key held goes up', () => {
  const t = setup()
  // ShiftRight held before focus: KeyE brings ShiftLeft down
  t.h.keyDown(k('KeyE', { shiftKey: true }))
  t.h.keyUp(k('KeyE', { shiftKey: true }))
  t.h.keyUp(k('ShiftRight'))
  assert.deepEqual(t.sent, [key('down', 0xe1), key('down', 0x08), key('up', 0x08), key('up', 0xe1)])
  // both sides held: one released keeps the other down
  const u = setup()
  u.h.keyDown(k('ShiftLeft', { shiftKey: true }))
  u.h.keyDown(k('ShiftRight', { shiftKey: true }))
  u.h.keyDown(k('KeyE', { shiftKey: true }))
  u.h.keyUp(k('ShiftLeft', { shiftKey: true }))
  assert.equal(u.sent.filter((m) => m.dir === 'up').length, 1)
  u.h.keyUp(k('ShiftRight'))
  assert.deepEqual(u.sent.at(-1), key('up', 0xe5))
})

test('Windows: AltGr (Control+Alt with AltGraph) types, it is not a shortcut', () => {
  const t = setup({ mac: false })
  const altGr = { ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' }
  assert.equal(t.h.keyDown(k('KeyQ', altGr)), 'handled')
  assert.deepEqual(t.sent, [key('down', 0xe2), key('down', 0x14)])
  assert.equal(t.h.keyDown(k('KeyA', altGr)), 'handled', 'not a Cmd combo either')
  assert.deepEqual(t.sent.at(-1), key('down', 0x04))
})

test('a held key repeats on the device: each OS repeat is an up then a down (the simulator does not repeat)', () => {
  const t = setup()
  t.h.keyDown(k('Backspace'))
  assert.equal(t.h.keyDown(k('Backspace', { repeat: true })), 'handled')
  assert.equal(t.h.keyDown(k('Backspace', { repeat: true })), 'handled')
  assert.equal(t.h.keyUp(k('Backspace')), 'handled')
  assert.deepEqual(t.sent, [
    key('down', 0x2a), key('up', 0x2a), key('down', 0x2a), key('up', 0x2a), key('down', 0x2a), key('up', 0x2a)
  ])
  // with Shift held: Shift stays down across the repeats
  const u = setup()
  u.h.keyDown(k('ShiftLeft', { shiftKey: true }))
  u.h.keyDown(k('KeyX', { shiftKey: true }))
  u.h.keyDown(k('KeyX', { shiftKey: true, repeat: true }))
  assert.deepEqual(u.sent, [key('down', 0xe1), key('down', 0x1b), key('up', 0x1b), key('down', 0x1b)])
  // blur after repeats releases it once
  u.h.blur()
  assert.deepEqual(u.sent.slice(4), [key('up', 0xe1), key('up', 0x1b)])
})
