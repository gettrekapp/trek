// scripts/simPointer.test.mjs — pointer → frame fractions and the wheel-to-swipe synthesizer (S2 input).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { frameFraction, clamp01, createWheelSwipe } from '../plugins/sim/client/pointer.ts'

const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`)

test('frameFraction: exact fit maps linearly', () => {
  const r = frameFraction(150, 250, { left: 100, top: 200, width: 200, height: 400 }, { width: 100, height: 200 })
  approx(r.x, 0.25); approx(r.y, 0.125)
})

test('frameFraction: letterboxed horizontally (pillarbox) and outside the picture is null', () => {
  const canvas = { left: 0, top: 0, width: 400, height: 200 }
  const frame = { width: 100, height: 200 } // image is 100x200 centred at x 150..250
  assert.equal(frameFraction(100, 100, canvas, frame), null)
  const r = frameFraction(200, 100, canvas, frame)
  approx(r.x, 0.5); approx(r.y, 0.5)
  assert.deepEqual(frameFraction(150, 0, canvas, frame), { x: 0, y: 0 })
})

test('frameFraction: letterboxed vertically', () => {
  const canvas = { left: 10, top: 10, width: 100, height: 300 }
  const frame = { width: 100, height: 100 } // image y 110..210
  assert.equal(frameFraction(60, 50, canvas, frame), null)
  const r = frameFraction(60, 160, canvas, frame)
  approx(r.x, 0.5); approx(r.y, 0.5)
})

test('frameFraction: zero sizes are null', () => {
  assert.equal(frameFraction(1, 1, { left: 0, top: 0, width: 0, height: 10 }, { width: 1, height: 1 }), null)
  assert.equal(frameFraction(1, 1, { left: 0, top: 0, width: 10, height: 10 }, { width: 0, height: 1 }), null)
})

test('clamp01', () => {
  assert.equal(clamp01(-1), 0); assert.equal(clamp01(2), 1); assert.equal(clamp01(0.3), 0.3)
})

function rig(idleMs) {
  const sent = []
  let t = 0
  const timers = new Map()
  let nextId = 1
  const sw = createWheelSwipe({
    send: (m) => sent.push(m),
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: t + ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
    ...(idleMs === undefined ? {} : { idleMs }),
  })
  const advance = (ms) => {
    t += ms
    for (const [id, tm] of [...timers]) if (tm.at <= t) { timers.delete(id); tm.fn() }
  }
  return { sw, sent, advance, timers }
}
const wheel = (sw, p, dx, dy) => sw.wheel(p, dx, dy, { width: 200, height: 400 })

test('wheel swipe: down at p, move per event (inverted, scaled), up after idle', () => {
  const { sw, sent, advance } = rig()
  wheel(sw, { x: 0.5, y: 0.5 }, 0, 40)
  assert.deepEqual(sent[0], { t: 'touch', phase: 'down', x: 0.5, y: 0.5 })
  assert.equal(sent[1].phase, 'move'); approx(sent[1].x, 0.5); approx(sent[1].y, 0.4)
  wheel(sw, { x: 0.9, y: 0.9 }, 20, 0)
  approx(sent[2].x, 0.4); approx(sent[2].y, 0.4)
  assert.equal(sent.length, 3)
  advance(119); assert.equal(sent.length, 3)
  advance(1)
  assert.equal(sent.length, 4)
  assert.equal(sent[3].phase, 'up'); approx(sent[3].x, 0.4); approx(sent[3].y, 0.4)
  advance(1000); assert.equal(sent.length, 4)
})

test('wheel swipe: events reset the idle timer; position clamps', () => {
  const { sw, sent, advance } = rig(100)
  wheel(sw, { x: 0.05, y: 0.05 }, 1000, 1000)
  assert.deepEqual([sent[1].x, sent[1].y], [0, 0])
  advance(90); wheel(sw, { x: 0, y: 0 }, 0, 0); advance(90)
  assert.equal(sent.at(-1).phase, 'move')
  advance(10)
  assert.equal(sent.at(-1).phase, 'up')
})

test('wheel swipe: a second swipe starts fresh at its own point', () => {
  const { sw, sent, advance } = rig()
  wheel(sw, { x: 0.2, y: 0.2 }, 0, 0); advance(120)
  wheel(sw, { x: 0.7, y: 0.8 }, 0, 0)
  const downs = sent.filter((m) => m.phase === 'down')
  assert.deepEqual(downs.map((m) => [m.x, m.y]), [[0.2, 0.2], [0.7, 0.8]])
})

test('wheel swipe: end() lifts an active swipe immediately, no-op when idle', () => {
  const { sw, sent, timers } = rig()
  sw.end(); assert.equal(sent.length, 0)
  wheel(sw, { x: 0.5, y: 0.5 }, 0, 0)
  sw.end()
  assert.equal(sent.at(-1).phase, 'up')
  assert.equal(timers.size, 0)
  sw.end(); assert.equal(sent.filter((m) => m.phase === 'up').length, 1)
  assert.equal(sw.active(), false)
})
