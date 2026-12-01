// scripts/simInputQueue.test.mjs — the sim plugin's per-device input queue (iOS Simulator S2): one request in flight,
// move coalescing, one finger per device, lifting a gone viewer's finger, the cap, throttled failure logs, clear.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInputQueue, MAX_QUEUED } from '../plugins/sim/server/inputQueue.ts'

/** A send that records each call and settles only when the test says so */
function fakeSend() {
  const calls = []
  const send = (udid, event) => new Promise((resolve, reject) => calls.push({ udid, event, resolve, reject }))
  /** Answers the oldest unsettled call and lets the queue move on */
  const settle = async (err) => {
    const c = calls.find((x) => !x.done)
    c.done = true
    if (err) c.reject(err)
    else c.resolve()
    await new Promise((r) => setTimeout(r, 0))
  }
  const drain = async () => { while (calls.some((c) => !c.done)) await settle() }
  return { calls, send, settle, drain, events: () => calls.map((c) => c.event) }
}
function fakeLog() {
  const warns = []
  return { warns, info() {}, warn: (m) => warns.push(m) }
}
const down = (x, y) => ({ t: 'touch', phase: 'down', x, y })
const move = (x, y) => ({ t: 'touch', phase: 'move', x, y })
const up = (x, y) => ({ t: 'touch', phase: 'up', x, y })
const key = (usage, dir = 'down') => ({ t: 'key', dir, usage })

test('one request in flight per device; items go in order', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(4))
  queue.push('U1', 1, key(4, 'up'))
  queue.push('U1', 1, { t: 'text', text: 'hi' })
  queue.push('U1', 1, { t: 'button', name: 'home' })
  assert.equal(s.calls.length, 1, 'one in flight')
  assert.equal(s.calls[0].udid, 'U1')
  await s.drain()
  assert.deepEqual(s.events(), [key(4), key(4, 'up'), { t: 'text', text: 'hi' }, { t: 'button', name: 'home' }])
})

test('devices have their own queues', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(4))
  queue.push('U2', 2, key(5))
  assert.deepEqual(s.calls.map((c) => c.udid), ['U1', 'U2'])
})

test('consecutive queued moves coalesce to the newest; downs and ups never do', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1)) // in flight
  queue.push('U1', 1, move(0.2, 0.2))
  queue.push('U1', 1, move(0.3, 0.3))
  queue.push('U1', 1, move(0.4, 0.4))
  queue.push('U1', 1, up(0.4, 0.4))
  queue.push('U1', 1, down(0.5, 0.5))
  queue.push('U1', 1, up(0.5, 0.5))
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1), move(0.4, 0.4), up(0.4, 0.4), down(0.5, 0.5), up(0.5, 0.5)])
})

test('a move in flight is not replaced; the next one queues behind it', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0, 0)); await s.settle()
  queue.push('U1', 1, move(0.1, 0.1)) // in flight
  queue.push('U1', 1, move(0.2, 0.2))
  await s.drain()
  assert.deepEqual(s.events(), [down(0, 0), move(0.1, 0.1), move(0.2, 0.2)])
})

test('keys and text between moves are kept, and the moves around them stay apart', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0, 0))
  queue.push('U1', 1, move(0.1, 0.1))
  queue.push('U1', 2, key(4))
  queue.push('U1', 1, move(0.2, 0.2))
  queue.push('U1', 1, move(0.3, 0.3))
  await s.drain()
  assert.deepEqual(s.events(), [down(0, 0), move(0.1, 0.1), key(4), move(0.3, 0.3)])
})

test('one finger per device: another viewer\'s down, move and up are ignored while the first holds it', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1))
  queue.push('U1', 2, down(0.9, 0.9))
  queue.push('U1', 2, move(0.8, 0.8))
  queue.push('U1', 2, up(0.8, 0.8))
  queue.push('U1', 1, up(0.2, 0.2))
  // the finger is free again: viewer 2 may press now
  queue.push('U1', 2, down(0.7, 0.7))
  queue.push('U1', 2, up(0.7, 0.7))
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1), up(0.2, 0.2), down(0.7, 0.7), up(0.7, 0.7)])
})

test('a move or up with no finger down is ignored; other viewers\' keys still go', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, move(0.1, 0.1))
  queue.push('U1', 1, up(0.1, 0.1))
  queue.push('U1', 1, down(0.1, 0.1))
  queue.push('U1', 2, key(4))
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1), key(4)])
})

test('viewerGone lifts its finger at the last position and drops its queued moves', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1)) // in flight
  queue.push('U1', 1, move(0.2, 0.2))
  queue.push('U1', 2, key(4))
  queue.push('U1', 1, move(0.3, 0.3))
  queue.viewerGone('U1', 1)
  // another viewer can take the finger now
  queue.push('U1', 2, down(0.5, 0.5))
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1), key(4), up(0.3, 0.3), down(0.5, 0.5)])
})

test('viewerGone for a viewer without the finger sends nothing', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1))
  queue.viewerGone('U1', 2)
  queue.viewerGone('U9', 1)
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1)])
})

test(`the cap: past ${MAX_QUEUED} queued items new moves are dropped first, then others refused, with one warning`, async () => {
  const s = fakeSend(); const log = fakeLog(); const queue = createInputQueue({ send: s.send, log })
  queue.push('U1', 1, key(4)) // in flight
  queue.push('U1', 1, down(0, 0))
  for (let i = 0; i < MAX_QUEUED - 2; i++) queue.push('U1', 1, key(5))
  queue.push('U1', 1, move(0.5, 0.5)) // the last queued item: fills the queue
  queue.push('U1', 1, move(0.6, 0.6)) // coalesces into it: no growth
  queue.push('U1', 1, key(6)) // full: takes the queued move's place
  queue.push('U1', 1, move(0.7, 0.7)) // full: dropped
  queue.push('U1', 1, key(7)) // full, no move to drop: refused
  queue.push('U1', 1, key(8)) // refused
  assert.equal(log.warns.length, 1, log.warns.join('\n'))
  assert.match(log.warns[0], /U1/)
  await s.drain()
  const events = s.events()
  assert.equal(events.length, MAX_QUEUED + 1)
  assert.deepEqual(events.at(-1), key(6))
  assert.ok(!events.some((e) => e.t === 'touch' && e.phase === 'move'))
  assert.ok(!events.some((e) => e.usage === 7 || e.usage === 8))
})

test('viewerGone\'s up gets in even when the queue is full', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.2, 0.3)) // in flight
  for (let i = 0; i < MAX_QUEUED; i++) queue.push('U1', 2, key(5))
  queue.viewerGone('U1', 1)
  await s.drain()
  assert.deepEqual(s.events().at(-1), up(0.2, 0.3))
})

test('send failures are logged at most once a minute per device; the queue goes on', async () => {
  let clock = 0
  const s = fakeSend(); const log = fakeLog()
  const queue = createInputQueue({ send: s.send, log, now: () => clock })
  queue.push('U1', 1, key(4)); queue.push('U1', 1, key(5)); queue.push('U2', 1, key(6))
  await s.settle(new Error('boom 1'))
  await s.settle(new Error('boom U2'))
  await s.settle(new Error('boom 2'))
  assert.equal(log.warns.length, 2, log.warns.join('\n'))
  assert.match(log.warns[0], /U1.*boom 1/)
  assert.match(log.warns[1], /U2.*boom U2/)
  clock += 59_999
  queue.push('U1', 1, key(7)); await s.settle(new Error('boom 3'))
  assert.equal(log.warns.length, 2)
  clock += 1
  queue.push('U1', 1, key(8)); await s.settle(new Error('boom 4'))
  assert.equal(log.warns.length, 3)
  assert.match(log.warns[2], /boom 4/)
  queue.push('U1', 1, key(9)); await s.settle()
  assert.deepEqual(s.events().map((e) => e.usage), [4, 6, 5, 7, 8, 9])
})

test('a send that throws synchronously is logged and the queue goes on', async () => {
  const sent = []; const log = fakeLog()
  const queue = createInputQueue({ send: async (udid, e) => { if (e.usage === 4) throw new Error('sync'); sent.push(e) }, log })
  queue.push('U1', 1, key(4)); queue.push('U1', 1, key(5))
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(sent, [key(5)])
  assert.equal(log.warns.length, 1)
})

test('clear drops queued items and the finger', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1)) // in flight
  queue.push('U1', 1, move(0.2, 0.2))
  queue.push('U1', 1, key(4))
  queue.clear('U1')
  // no finger: nothing to lift, and another viewer may press
  queue.viewerGone('U1', 1)
  queue.push('U1', 2, down(0.5, 0.5))
  assert.equal(s.calls.length, 1, 'still one in flight')
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1), down(0.5, 0.5)])
})

test('an up is never refused at the cap: the finger is lifted and free again', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.2, 0.3)) // in flight
  for (let i = 0; i < MAX_QUEUED; i++) queue.push('U1', 2, key(5))
  queue.push('U1', 1, up(0.2, 0.3))
  await s.drain()
  assert.deepEqual(s.events().at(-1), up(0.2, 0.3))
  queue.push('U1', 2, down(0.6, 0.6))
  await s.drain()
  assert.deepEqual(s.events().at(-1), down(0.6, 0.6))
})

test('the overflow warning comes again once the queue has drained below half', async () => {
  const s = fakeSend(); const log = fakeLog(); const queue = createInputQueue({ send: s.send, log })
  const overflow = () => { for (let i = 0; i <= MAX_QUEUED + 1; i++) queue.push('U1', 1, key(5)) }
  overflow(); overflow()
  assert.equal(log.warns.length, 1)
  await s.drain()
  overflow()
  assert.equal(log.warns.length, 2)
})

test('after clear, an up from the viewer that held the finger is ignored', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1))
  queue.clear('U1')
  queue.push('U1', 1, up(0.1, 0.1))
  await s.drain()
  assert.deepEqual(s.events(), [down(0.1, 0.1)])
})

test('clear with lift sends one up where the finger was, then drops the state', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, down(0.1, 0.1)) // in flight
  queue.push('U1', 1, move(0.4, 0.5))
  queue.push('U1', 2, key(4))
  queue.clear('U1', { lift: true })
  queue.viewerGone('U1', 1) // the finger is already lifted: no second up
  await s.drain()
  queue.clear('U1', { lift: true }) // no finger or keys now: nothing
  await s.drain()
  // viewer 2's key was down (as queued): released too
  assert.deepEqual(s.events(), [down(0.1, 0.1), up(0.4, 0.5), key(4, 'up')])
})

test('viewerGone releases the keys that viewer holds down, not the others\'', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(0xe1)) // in flight
  queue.push('U1', 1, key(4))
  queue.push('U1', 1, key(4, 'up'))
  queue.push('U1', 1, key(5))
  queue.push('U1', 2, key(6))
  queue.viewerGone('U1', 1)
  queue.viewerGone('U1', 1) // already released: nothing more
  await s.drain()
  assert.deepEqual(s.events(), [key(0xe1), key(4), key(4, 'up'), key(5), key(6), key(0xe1, 'up'), key(5, 'up')])
})

test('clear without lift forgets the keys; with lift releases every viewer\'s keys', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(4))
  await s.drain()
  queue.clear('U1')
  queue.viewerGone('U1', 1)
  await s.drain()
  assert.deepEqual(s.events(), [key(4)])
  queue.push('U1', 1, key(7))
  queue.push('U1', 2, key(8))
  await s.drain()
  queue.clear('U1', { lift: true })
  await s.drain()
  assert.deepEqual(s.events().slice(3), [key(7, 'up'), key(8, 'up')])
})

test('a key up for a key the viewer never pressed is dropped (not forced past the cap); another viewer\'s key stays down', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(4)) // in flight
  queue.push('U1', 2, key(9, 'up')) // never pressed: dropped
  queue.push('U1', 2, key(4, 'up')) // viewer 1's key: not viewer 2's to release
  for (let i = 0; i < MAX_QUEUED; i++) queue.push('U1', 2, key(5))
  queue.push('U1', 2, key(7, 'up')) // past the cap, never pressed: not forced
  await s.drain()
  const ups = s.events().filter((e) => e.dir === 'up')
  assert.deepEqual(ups, [])
  queue.viewerGone('U1', 1)
  await s.drain()
  assert.deepEqual(s.events().at(-1), key(4, 'up'), "viewer 1's key is still released when it leaves")
})

test('a key up is never refused at the cap', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(4)) // in flight
  for (let i = 0; i < MAX_QUEUED; i++) queue.push('U1', 2, key(5))
  queue.push('U1', 1, key(4, 'up'))
  await s.drain()
  assert.deepEqual(s.events().at(-1), key(4, 'up'))
})

test('a repeat (up then down) keeps the key held for the viewer: released when it leaves', async () => {
  const s = fakeSend(); const queue = createInputQueue({ send: s.send, log: fakeLog() })
  queue.push('U1', 1, key(0x2a))
  queue.push('U1', 1, key(0x2a, 'up'))
  queue.push('U1', 1, key(0x2a))
  queue.push('U1', 1, key(0x2a, 'up'))
  queue.push('U1', 1, key(0x2a))
  queue.viewerGone('U1', 1)
  await s.drain()
  assert.deepEqual(s.events(), [key(0x2a), key(0x2a, 'up'), key(0x2a), key(0x2a, 'up'), key(0x2a), key(0x2a, 'up')])
})

test('a reply with skipped characters is logged at most once a minute per device', async () => {
  let t = 0
  const log = fakeLog()
  const replies = [{ skipped: 2 }, { skipped: 1 }, {}, { skipped: 0 }, { skipped: 3 }]
  const sent = []
  const queue = createInputQueue({ send: async (udid, e) => { sent.push(e); return replies.shift() }, log, now: () => t })
  const flush = () => new Promise((r) => setTimeout(r, 0))
  queue.push('U1', 1, { t: 'text', text: 'a😀😀' }); await flush()
  queue.push('U1', 1, { t: 'text', text: '😀' }); await flush()
  queue.push('U1', 1, { t: 'text', text: 'ok' }); await flush()
  queue.push('U1', 1, { t: 'text', text: 'ok' }); await flush()
  assert.equal(log.warns.length, 1)
  assert.match(log.warns[0], /U1 couldn't type 2 characters/)
  t = 60_000
  queue.push('U1', 1, { t: 'text', text: '😀😀😀' }); await flush()
  assert.equal(log.warns.length, 2)
  assert.match(log.warns[1], /3 characters/)
})
