// scripts/simInputController.test.mjs — the Simulator column's event → input message logic (S2 input): pointer
// down/move/up with moves coalesced per animation frame, the wheel swipe, keys (repeat, Escape, paste shortcut, blur),
// paste, and rotateNext.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInputHandlers, rotateNext } from '../plugins/sim/client/inputController.ts'
import { MAX_TEXT } from '../plugins/sim/shared/input.ts'

function setup() {
  const sent = []
  let nextId = 1
  const frames = new Map()
  const timers = new Map()
  const h = createInputHandlers({
    send: (m) => sent.push(m),
    raf: (fn) => { const id = nextId++; frames.set(id, fn); return id },
    cancelRaf: (id) => { frames.delete(id) },
    setTimeout: (fn) => { const id = nextId++; timers.set(id, fn); return id },
    clearTimeout: (id) => { timers.delete(id) }
  })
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

test('keys: down/up with HID usages; auto-repeat and unknown keys ignored (not handled)', () => {
  const t = setup()
  assert.equal(t.h.keyDown({ code: 'KeyA', repeat: false }), 'handled')
  assert.equal(t.h.keyDown({ code: 'KeyA', repeat: true }), 'handled', 'a repeat is swallowed, not sent')
  assert.equal(t.h.keyUp({ code: 'KeyA' }), 'handled')
  assert.deepEqual(t.sent, [key('down', 0x04), key('up', 0x04)])
  assert.equal(t.h.keyDown({ code: 'NumpadMultiply', repeat: false }), 'ignored')
  assert.equal(t.h.keyUp({ code: 'NumpadMultiply' }), 'ignored')
  assert.equal(t.h.keyUp({ code: 'KeyB' }), 'ignored', 'an up without a down is not sent')
  assert.equal(t.sent.length, 2)
})

test('keys: Escape is not sent (the column blurs); Cmd/Ctrl+V is left for paste', () => {
  const t = setup()
  assert.equal(t.h.keyDown({ code: 'Escape', repeat: false }), 'escape')
  assert.equal(t.h.keyUp({ code: 'Escape' }), 'ignored')
  assert.equal(t.h.keyDown({ code: 'KeyV', repeat: false, metaKey: true }), 'ignored')
  assert.equal(t.h.keyDown({ code: 'KeyV', repeat: false, ctrlKey: true }), 'ignored')
  assert.equal(t.h.keyUp({ code: 'KeyV' }), 'ignored')
  assert.deepEqual(t.sent, [])
})

test('blur releases the keys still down, once', () => {
  const t = setup()
  t.h.keyDown({ code: 'ShiftLeft', repeat: false })
  t.h.keyDown({ code: 'KeyQ', repeat: false })
  t.h.blur()
  assert.deepEqual(t.sent.slice(2), [key('up', 0xe1), key('up', 0x14)])
  t.h.blur()
  assert.equal(t.sent.length, 4)
  assert.equal(t.h.keyUp({ code: 'KeyQ' }), 'ignored')
})

test('paste: text truncated to MAX_TEXT; empty skipped', () => {
  const t = setup()
  assert.equal(t.h.paste(''), false)
  assert.equal(t.h.paste('hi'), true)
  assert.equal(t.h.paste('x'.repeat(MAX_TEXT + 10)), true)
  assert.deepEqual(t.sent[0], { t: 'text', text: 'hi' })
  assert.equal(t.sent[1].text.length, MAX_TEXT)
  assert.equal(t.sent.length, 2)
})

test('dispose: lifts the finger, the wheel swipe and the keys; cancels the frame', () => {
  const t = setup()
  t.h.keyDown({ code: 'KeyA', repeat: false })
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
