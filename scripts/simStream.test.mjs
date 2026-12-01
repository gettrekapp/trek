// scripts/simStream.test.mjs — /sim/stream's fan-out (iOS Simulator S1a) over a fake helper and fake sockets: one
// helper stream per device, each viewer starting at a keyframe, backpressure, and the close codes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStreams } from '../plugins/sim/server/streams.ts'

function fakeHelper() {
  const video = new Set(); const events = new Set(); const exits = new Set(); const requests = []
  return {
    requests,
    request: async (op, params) => { requests.push({ op, ...params }); return op === 'streamStart' ? { width: 604, height: 1312 } : {} },
    onVideo: (l) => { video.add(l); return () => video.delete(l) },
    onEvent: (l) => { events.add(l); return () => events.delete(l) },
    onExit: (l) => { exits.add(l); return () => exits.delete(l) },
    emitExit: (e) => { for (const l of exits) l(e) },
    emitVideo: (f) => { for (const l of video) l(f) },
    emitEvent: (e) => { for (const l of events) l(e) }
  }
}
const devicesFor = (state = 'booted') => ({ forWorktree: async () => ({ device: { udid: 'U1', name: 'iPhone', state, runtime: '', deviceType: '' }, own: false }), state: () => state, touch: () => {} })
function fakeSocket() {
  const sent = []; let closed; const onClose = []; const onMessage = []; let buffered = 0
  return { sent, get closed() { return closed }, setBuffered: (n) => { buffered = n },
    /** The client sends a text message */
    message: (text) => onMessage.forEach((l) => l(typeof text === 'string' ? text : JSON.stringify(text))),
    send: (d) => sent.push(d),
    close: (code, reason) => { if (closed) return; closed = { code, reason }; onClose.forEach((l) => l()) },
    onMessage: (l) => onMessage.push(l), onClose: (l) => onClose.push(l), bufferedAmount: () => buffered }
}
const host = (enabled = true) => ({ log: { info() {}, warn() {} }, isEnabled: () => enabled })
const KEY = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x32, 0, 0, 0, 1, 0x68, 1, 0, 0, 0, 1, 0x65, 1])
const DELTA = new Uint8Array([0, 0, 0, 1, 0x41, 2])
const q = (s) => ({ caller: 'c', query: new URLSearchParams(s) })
const tick = () => new Promise((r) => setTimeout(r, 0))

test('first viewer starts the stream; format then chunks, starting at a keyframe', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  const start = helper.requests.find((r) => r.op === 'streamStart')
  assert.equal(start.scale, 0.5)
  assert.equal(start.fps, 30)
  assert.equal(start.udid, 'U1')
  helper.emitVideo({ streamId: start.streamId, key: false, timestampMicros: 0n, au: DELTA })
  helper.emitVideo({ streamId: start.streamId, key: true, timestampMicros: 1n, au: KEY })
  helper.emitVideo({ streamId: start.streamId, key: false, timestampMicros: 2n, au: DELTA })
  const format = JSON.parse(s.sent[0])
  assert.deepEqual(format, { type: 'format', codec: 'avc1.640032', width: 604, height: 1312, udid: 'U1' })
  assert.equal(s.sent.length, 3) // format, key, delta (the leading delta dropped)
  assert.equal(Buffer.from(s.sent[1]).readUInt32BE(0), 1)
  assert.equal(Buffer.from(s.sent[2]).readUInt32BE(0), 0)
  assert.equal(Buffer.from(s.sent[2]).readBigUInt64BE(4), 2n)
  assert.deepEqual([...Buffer.from(s.sent[2]).subarray(12)], [...DELTA])
})

test('last viewer leaving stops the stream; a second viewer asks for a keyframe', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const a = fakeSocket(); const b = fakeSocket()
  streams.accept(a, q('projectId=p&worktreeId=w')); await tick()
  const { streamId } = helper.requests.find((r) => r.op === 'streamStart')
  helper.emitVideo({ streamId, key: true, timestampMicros: 1n, au: KEY })
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  assert.ok(helper.requests.some((r) => r.op === 'keyFrame' && r.streamId === streamId))
  assert.equal(helper.requests.filter((r) => r.op === 'streamStart').length, 1)
  // b gets the (known) format at once, then skips deltas until its first keyframe
  assert.equal(JSON.parse(b.sent[0]).type, 'format')
  helper.emitVideo({ streamId, key: false, timestampMicros: 2n, au: DELTA })
  assert.equal(b.sent.length, 1)
  helper.emitVideo({ streamId, key: true, timestampMicros: 3n, au: KEY })
  assert.equal(b.sent.length, 2)
  a.close()
  await tick()
  assert.ok(!helper.requests.some((r) => r.op === 'streamStop'), 'b still watches')
  b.close(); await tick()
  assert.ok(helper.requests.some((r) => r.op === 'streamStop' && r.streamId === streamId))
})

test('a slow viewer drops frames until the next keyframe', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  const { streamId } = helper.requests.find((r) => r.op === 'streamStart')
  helper.emitVideo({ streamId, key: true, timestampMicros: 1n, au: KEY })
  s.setBuffered(600 * 1024)
  helper.emitVideo({ streamId, key: false, timestampMicros: 2n, au: DELTA })
  s.setBuffered(0)
  helper.emitVideo({ streamId, key: false, timestampMicros: 3n, au: DELTA })
  const before = s.sent.length
  helper.emitVideo({ streamId, key: true, timestampMicros: 4n, au: KEY })
  assert.equal(s.sent.length, before + 1)
  assert.equal(before, 2) // format + first key; both deltas dropped
})

test('a slow viewer asks for a keyframe once its buffer drains below the low-water mark', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  const { streamId } = helper.requests.find((r) => r.op === 'streamStart')
  helper.emitVideo({ streamId, key: true, timestampMicros: 1n, au: KEY })
  const keyFrames = () => helper.requests.filter((r) => r.op === 'keyFrame').length
  s.setBuffered(600 * 1024)
  helper.emitVideo({ streamId, key: false, timestampMicros: 2n, au: DELTA })
  s.setBuffered(200 * 1024) // under high water, over low water: no request yet
  helper.emitVideo({ streamId, key: false, timestampMicros: 3n, au: DELTA })
  await tick()
  assert.equal(keyFrames(), 0)
  s.setBuffered(100 * 1024)
  helper.emitVideo({ streamId, key: false, timestampMicros: 4n, au: DELTA })
  helper.emitVideo({ streamId, key: false, timestampMicros: 5n, au: DELTA })
  await tick()
  assert.equal(keyFrames(), 1, 'asked once')
})

test('a keyframe before streamStart answers is skipped; the viewer starts at the next one', async () => {
  let answer
  const helper = fakeHelper()
  const inner = helper.request
  helper.request = (op, params) => (op === 'streamStart' ? new Promise((r) => { answer = () => r(inner(op, params)) }) : inner(op, params))
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  assert.ok(answer, 'streamStart asked')
  // the fake records the request only once answered; the stream id is the first one
  helper.emitVideo({ streamId: 1, key: true, timestampMicros: 1n, au: KEY })
  assert.equal(s.sent.length, 0)
  answer(); await tick(); await tick()
  const binary = () => s.sent.filter((m) => typeof m !== 'string').length
  // The codec (from that keyframe) and the size are known now: the format may go out, but no chunk until a keyframe.
  assert.deepEqual(s.sent.map((m) => JSON.parse(m).type), ['format'])
  helper.emitVideo({ streamId: 1, key: false, timestampMicros: 2n, au: DELTA })
  assert.equal(binary(), 0)
  helper.emitVideo({ streamId: 1, key: true, timestampMicros: 3n, au: KEY })
  assert.equal(binary(), 1)
  assert.equal(s.sent.filter((m) => typeof m === 'string').length, 1, 'the format once')
})

test('not booted → 4004; streamEnded closes viewers with 4004', async () => {
  const helper = fakeHelper()
  const off = fakeSocket()
  createStreams(host(), helper, devicesFor('shutdown')).accept(off, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(off.closed.code, 4004)
  assert.equal(off.closed.reason, 'not booted')
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  const { streamId } = helper.requests.filter((r) => r.op === 'streamStart').at(-1)
  helper.emitEvent({ event: 'streamEnded', streamId })
  assert.equal(s.closed.code, 4004)
  assert.equal(s.closed.reason, 'stream ended')
  // a new viewer starts a fresh stream
  const again = fakeSocket()
  streams.accept(again, q('projectId=p&worktreeId=w')); await tick()
  const starts = helper.requests.filter((r) => r.op === 'streamStart')
  assert.notEqual(starts.at(-1).streamId, streamId)
})

test('the plugin off for the project → 4005, and no device is looked up', async () => {
  const helper = fakeHelper()
  let looked = false
  const devices = { forWorktree: async () => { looked = true; throw new Error('no') } }
  const s = fakeSocket()
  createStreams(host(false), helper, devices).accept(s, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(s.closed.code, 4005)
  assert.match(s.closed.reason, /off for this project/)
  assert.equal(looked, false)
  assert.equal(helper.requests.length, 0)
})

test('no device → 4004; helper unavailable → 4005; the reason is at most 123 UTF-8 bytes', async () => {
  const helper = fakeHelper()
  const failing = (err) => ({ forWorktree: async () => { throw err } })
  const none = fakeSocket()
  createStreams(host(), helper, failing(Object.assign(new Error('No simulator is chosen'), { details: { reason: 'no-device' } }))).accept(none, q('projectId=p&worktreeId=w'))
  await tick()
  assert.deepEqual(none.closed, { code: 4004, reason: 'No simulator is chosen' })
  const long = 'é'.repeat(100) + '🙂'.repeat(20) // 200 + 80 bytes, 120 chars
  const un = fakeSocket()
  createStreams(host(), helper, failing(Object.assign(new Error(long), { details: { reason: 'unavailable' } }))).accept(un, q('projectId=p&worktreeId=w'))
  await tick()
  assert.equal(un.closed.code, 4005)
  assert.ok(Buffer.byteLength(un.closed.reason, 'utf8') <= 123, `${Buffer.byteLength(un.closed.reason)} bytes`)
  assert.ok(un.closed.reason.length > 0)
  assert.ok(long.startsWith(un.closed.reason), 'cut at a character boundary')
})

test('a viewer that leaves while its device is looked up starts nothing', async () => {
  const helper = fakeHelper()
  let resolve
  const devices = { forWorktree: () => new Promise((r) => { resolve = () => r({ device: { udid: 'U1', name: '', state: 'booted', runtime: '', deviceType: '' }, own: false }) }) }
  const s = fakeSocket()
  createStreams(host(), helper, devices).accept(s, q('projectId=p&worktreeId=w'))
  s.close(1000)
  resolve(); await tick()
  assert.equal(helper.requests.length, 0)
})

test('closeAll closes every viewer with 1001 and asks the (about to stop) helper for nothing', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const a = fakeSocket(); const b = fakeSocket()
  streams.accept(a, q('projectId=p&worktreeId=w')); streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  streams.closeAll(); await tick()
  assert.equal(a.closed.code, 1001)
  assert.equal(b.closed.code, 1001)
  assert.equal(helper.requests.filter((r) => r.op === 'streamStop').length, 0)
  const late = fakeSocket()
  streams.accept(late, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(late.closed.code, 1001)
})

/** A helper whose streamStart answers only when the test says so (the request is recorded when it is sent) */
function deferredStartHelper() {
  const helper = fakeHelper()
  const inner = helper.request
  const answers = []
  helper.request = (op, params) => {
    if (op !== 'streamStart') return inner(op, params)
    helper.requests.push({ op, ...params })
    return new Promise((resolve, reject) => answers.push({ answer: () => resolve({ width: 604, height: 1312 }), fail: (err) => reject(err) }))
  }
  return { helper, answers }
}

test('the last viewer leaving before streamStart answers: streamStop waits for the start', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(answers.length, 1)
  s.close(1000); await tick()
  assert.ok(!helper.requests.some((r) => r.op === 'streamStop'), 'not before the start answered')
  answers[0].answer(); await tick(); await tick()
  const ops = helper.requests.map((r) => r.op)
  assert.deepEqual(ops, ['streamStart', 'streamStop'])
})

test('a start that times out after its viewers left is still stopped (trek-sim may start it late)', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  s.close(1000)
  answers[0].fail(Object.assign(new Error('trek-sim did not answer streamStart'), { code: 'TIMEOUT' })); await tick(); await tick()
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart', 'streamStop'])
  assert.equal(helper.requests[1].streamId, helper.requests[0].streamId)
})

test('a start that times out with viewers watching closes them 4004 and stops the stream', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  answers[0].fail(Object.assign(new Error('timed out'), { code: 'TIMEOUT' })); await tick(); await tick()
  assert.deepEqual(s.closed, { code: 4004, reason: 'timed out' })
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart', 'streamStop'])
})

test('a pending start that fails because the helper exited sends no streamStop', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  s.close(1000)
  // as the real helper does: pending requests are rejected, then the exit listeners run, in the same tick
  answers[0].fail(Object.assign(new Error('trek-sim stopped'), { code: 'FAILED' }))
  helper.emitExit({ gaveUp: false })
  await tick(); await tick()
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart'])
})

test('a start refused because the helper is unavailable sends no streamStop', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  answers[0].fail(Object.assign(new Error('Needs Xcode 27'), { code: 'UNAVAILABLE' })); await tick(); await tick()
  assert.equal(s.closed.code, 4005)
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart'])
})

test('a pending start that fails after dispose sends no streamStop', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  streams.closeAll()
  answers[0].fail(Object.assign(new Error('trek-sim stopped'), { code: 'FAILED' })); await tick(); await tick()
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart'])
})

test('a viewer joining before streamStart answers asks for no keyframe', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const a = fakeSocket(); const b = fakeSocket()
  streams.accept(a, q('projectId=p&worktreeId=w')); await tick()
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  answers[0].answer(); await tick()
  assert.deepEqual(helper.requests.map((r) => r.op), ['streamStart'])
  helper.emitVideo({ streamId: 1, key: true, timestampMicros: 1n, au: KEY })
  assert.equal(a.sent.length, 2)
  assert.equal(b.sent.length, 2)
})

test('a helper exit closes every viewer (4004 restarted, 4005 gave up); a new viewer gets a fresh streamStart', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const a = fakeSocket()
  streams.accept(a, q('projectId=p&worktreeId=w')); await tick()
  const first = helper.requests.find((r) => r.op === 'streamStart').streamId
  helper.emitExit({ gaveUp: false })
  assert.deepEqual(a.closed, { code: 4004, reason: 'trek-sim restarted' })
  assert.ok(!helper.requests.some((r) => r.op === 'streamStop'), 'the dead stream is not stopped')
  // the old stream's frames are ignored
  helper.emitVideo({ streamId: first, key: true, timestampMicros: 1n, au: KEY })
  const b = fakeSocket()
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  const starts = helper.requests.filter((r) => r.op === 'streamStart')
  assert.equal(starts.length, 2)
  assert.notEqual(starts[1].streamId, first)
  assert.ok(!helper.requests.some((r) => r.op === 'keyFrame'))
  helper.emitExit({ gaveUp: true })
  assert.deepEqual(b.closed, { code: 4005, reason: 'trek-sim stopped' })
})

test('joining viewers share one keyFrame request per 500 ms', async () => {
  let clock = 1000
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor(), { now: () => clock })
  const keyFrames = () => helper.requests.filter((r) => r.op === 'keyFrame').length
  const first = fakeSocket()
  streams.accept(first, q('projectId=p&worktreeId=w')); await tick()
  for (let i = 0; i < 3; i++) { streams.accept(fakeSocket(), q('projectId=p&worktreeId=w')); await tick() }
  assert.equal(keyFrames(), 1)
  clock += 499
  streams.accept(fakeSocket(), q('projectId=p&worktreeId=w')); await tick()
  assert.equal(keyFrames(), 1)
  clock += 1
  streams.accept(fakeSocket(), q('projectId=p&worktreeId=w')); await tick()
  assert.equal(keyFrames(), 2)
})

test('a device lookup refused as off closes with 4005', async () => {
  const s = fakeSocket()
  const devices = { forWorktree: async () => { throw Object.assign(new Error('The iOS Simulator plugin is off for this project'), { details: { reason: 'off' } }) } }
  createStreams(host(), fakeHelper(), devices).accept(s, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(s.closed.code, 4005)
})

// --- input (S2) ---

const inputs = (helper) => helper.requests.filter((r) => r.op === 'input')
/** A viewer that has its format (the stream's first keyframe went out) */
async function watching(streams, helper) {
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  const { streamId } = helper.requests.find((r) => r.op === 'streamStart')
  helper.emitVideo({ streamId, key: true, timestampMicros: 1n, au: KEY })
  return { s, streamId }
}

test('a viewer\'s input reaches the helper as input requests, in order', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s } = await watching(streams, helper)
  const msgs = [
    { t: 'touch', phase: 'down', x: 0.1, y: 0.2 },
    { t: 'touch', phase: 'up', x: 0.1, y: 0.2 },
    { t: 'key', dir: 'down', usage: 4 },
    { t: 'text', text: 'hi' },
    { t: 'button', name: 'home' }
  ]
  for (const m of msgs) s.message(m)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper), msgs.map((event) => ({ op: 'input', udid: 'U1', event })))
})

test('invalid input and input before the format are ignored', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w'))
  s.message({ t: 'button', name: 'home' }) // before the device is known
  await tick()
  s.message({ t: 'button', name: 'home' }) // before streamStart answered
  answers[0].answer(); await tick(); await tick()
  s.message({ t: 'button', name: 'home' }) // no keyframe yet: no codec, no format
  assert.equal(s.sent.length, 0)
  helper.emitVideo({ streamId: 1, key: true, timestampMicros: 1n, au: KEY })
  for (const bad of ['nope', '{}', { t: 'touch', phase: 'down', x: 2, y: 0 }, { t: 'button', name: 'applePay' }]) s.message(bad)
  s.message({ t: 'button', name: 'lock' })
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(inputs(helper), [{ op: 'input', udid: 'U1', event: { t: 'button', name: 'lock' } }])
})

test('closing a viewer mid-drag lifts its finger where it was', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s: a } = await watching(streams, helper)
  const b = fakeSocket()
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  a.message({ t: 'touch', phase: 'down', x: 0.1, y: 0.1 })
  a.message({ t: 'touch', phase: 'move', x: 0.3, y: 0.4 })
  a.close(1000)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event), [
    { t: 'touch', phase: 'down', x: 0.1, y: 0.1 },
    // the move was still queued behind the down: dropped, and the finger lifted at its position
    { t: 'touch', phase: 'up', x: 0.3, y: 0.4 }
  ])
})

test('the last viewer leaving mid-drag: the up goes before the stream stops', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s } = await watching(streams, helper)
  s.message({ t: 'touch', phase: 'down', x: 0.5, y: 0.5 })
  await tick()
  s.close(1000)
  for (let i = 0; i < 10; i++) await tick()
  const ops = helper.requests.map((r) => (r.op === 'input' ? r.event.phase : r.op))
  assert.deepEqual(ops, ['streamStart', 'down', 'up', 'streamStop'])
})

/** Devices whose last-seen state the test sets */
function mutableDevices() {
  const d = { current: 'booted' }
  d.forWorktree = async () => ({ device: { udid: 'U1', name: '', state: d.current, runtime: '', deviceType: '' }, own: false })
  d.touch = () => {}
  d.state = () => d.current
  return d
}

test('a stream that ends on a device still booted lifts the held finger once', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, mutableDevices())
  const { s, streamId } = await watching(streams, helper)
  s.message({ t: 'touch', phase: 'down', x: 0.5, y: 0.25 })
  helper.emitEvent({ event: 'streamEnded', streamId })
  assert.equal(s.closed.code, 4004)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event), [
    { t: 'touch', phase: 'down', x: 0.5, y: 0.25 },
    { t: 'touch', phase: 'up', x: 0.5, y: 0.25 }
  ])
})

test('a stream that ends because its device left booted drops the finger: no up', async () => {
  const devices = mutableDevices()
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devices)
  const { s, streamId } = await watching(streams, helper)
  s.message({ t: 'touch', phase: 'down', x: 0.5, y: 0.5 })
  devices.current = 'shutdown'
  helper.emitEvent({ event: 'streamEnded', streamId })
  assert.equal(s.closed.code, 4004)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event.phase), ['down'])
})

test('a helper exit drops the held finger too', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s } = await watching(streams, helper)
  s.message({ t: 'touch', phase: 'down', x: 0.5, y: 0.5 })
  helper.emitExit({ gaveUp: false })
  assert.equal(s.closed.code, 4004)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event.phase), ['down'])
})

test('a "not booted" connect leaves a live stream\'s finger alone', async () => {
  const devices = mutableDevices()
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devices)
  const { s } = await watching(streams, helper)
  s.message({ t: 'touch', phase: 'down', x: 0.5, y: 0.5 })
  // a stale lookup says U1 is shut down while its stream is still live
  devices.current = 'shutdown'
  const late = fakeSocket()
  streams.accept(late, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(late.closed.code, 4004)
  s.close(1000)
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event.phase), ['down', 'up'])
})

test('streamResized re-sends the format with the new size; viewers restart at the next keyframe', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s: a, streamId } = await watching(streams, helper)
  const b = fakeSocket()
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  helper.emitVideo({ streamId, key: false, timestampMicros: 2n, au: DELTA })
  const keyFrames = () => helper.requests.filter((r) => r.op === 'keyFrame').length
  const asked = keyFrames()
  helper.emitEvent({ event: 'streamResized', streamId, width: 1312, height: 604 })
  await tick()
  assert.equal(keyFrames(), asked + 1, 'a keyframe asked for')
  for (const v of [a, b]) {
    const last = v.sent.at(-1)
    assert.equal(typeof last, 'string')
    assert.deepEqual(JSON.parse(last), { type: 'format', codec: 'avc1.640032', width: 1312, height: 604, udid: 'U1' })
  }
  const counts = () => [a.sent.length, b.sent.length]
  const before = counts()
  helper.emitVideo({ streamId, key: false, timestampMicros: 3n, au: DELTA })
  assert.deepEqual(counts(), before, 'deltas wait for the keyframe')
  helper.emitVideo({ streamId, key: true, timestampMicros: 4n, au: KEY })
  assert.deepEqual(counts(), before.map((n) => n + 1), 'the keyframe, no second format')
  // a viewer joining now gets the new size
  const c = fakeSocket()
  streams.accept(c, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(JSON.parse(c.sent[0]).width, 1312)
  // unknown streams and bad sizes are ignored
  helper.emitEvent({ event: 'streamResized', streamId: 99, width: 10, height: 10 })
  helper.emitEvent({ event: 'streamResized', streamId, width: 'x', height: 10 })
  assert.equal(c.sent.length, 1)
})

test('a resize whose keyframe came before streamResized: viewers recover at the keyframe asked for', async () => {
  const helper = fakeHelper(); const streams = createStreams(host(), helper, devicesFor())
  const { s, streamId } = await watching(streams, helper)
  // trek-sim's first frame at the new size (an IDR) beats the event
  helper.emitVideo({ streamId, key: true, timestampMicros: 2n, au: KEY })
  helper.emitEvent({ event: 'streamResized', streamId, width: 1312, height: 604 })
  await tick()
  assert.ok(helper.requests.some((r) => r.op === 'keyFrame' && r.streamId === streamId))
  const before = s.sent.length
  helper.emitVideo({ streamId, key: false, timestampMicros: 3n, au: DELTA })
  assert.equal(s.sent.length, before)
  helper.emitVideo({ streamId, key: true, timestampMicros: 4n, au: KEY })
  assert.equal(s.sent.length, before + 1)
  assert.equal(Buffer.from(s.sent.at(-1)).readUInt32BE(0), 1)
})

test('a streamResized before streamStart answers wins over the reply\'s size; a keyframe is asked once started', async () => {
  const { helper, answers } = deferredStartHelper()
  const streams = createStreams(host(), helper, devicesFor())
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  helper.emitEvent({ event: 'streamResized', streamId: 1, width: 1312, height: 604 })
  assert.ok(!helper.requests.some((r) => r.op === 'keyFrame'), 'nothing to ask before the start')
  answers[0].answer(); await tick(); await tick()
  assert.ok(helper.requests.some((r) => r.op === 'keyFrame' && r.streamId === 1))
  helper.emitVideo({ streamId: 1, key: true, timestampMicros: 1n, au: KEY })
  const format = JSON.parse(s.sent[0])
  assert.equal(format.width, 1312)
  assert.equal(format.height, 604)
})

test('input is dropped once the plugin is off for the project (after the stream opened)', async () => {
  const helper = fakeHelper()
  let enabled = true
  const streams = createStreams({ log: { info() {}, warn() {} }, isEnabled: () => enabled }, helper, devicesFor())
  const { s } = await watching(streams, helper)
  s.message({ t: 'button', name: 'home' })
  enabled = false
  s.message({ t: 'button', name: 'lock' })
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(inputs(helper).map((r) => r.event.name), ['home'])
})

test('an own device: the viewer touches it; a failing touch is logged and the stream goes on', async () => {
  const helper = fakeHelper()
  const touched = []
  const devices = { ...devicesFor(), forWorktree: async () => ({ device: { udid: 'C1', name: '', state: 'booted', runtime: '', deviceType: '' }, own: true }), touch: (u) => { touched.push(u) } }
  const streams = createStreams(host(), helper, devices)
  const s = fakeSocket()
  streams.accept(s, q('projectId=p&worktreeId=w')); await tick()
  assert.deepEqual(touched, ['C1'])
  const warns = []
  const failing = { ...devices, touch: () => { throw new Error('disk full') } }
  const s2 = fakeSocket()
  createStreams({ ...host(), log: { info() {}, warn: (m) => warns.push(m) } }, fakeHelper(), failing).accept(s2, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(s2.closed, undefined)
  assert.match(warns.join('\n'), /disk full/)
})

test('a shared device is not touched', async () => {
  let touched = 0
  const devices = { ...devicesFor(), touch: () => { touched++ } }
  createStreams(host(), fakeHelper(), devices).accept(fakeSocket(), q('projectId=p&worktreeId=w')); await tick()
  assert.equal(touched, 0)
})

test('viewers(udid) counts the viewers of the device', async () => {
  const streams = createStreams(host(), fakeHelper(), devicesFor())
  assert.equal(streams.viewers('U1'), 0)
  const a = fakeSocket(); const b = fakeSocket()
  streams.accept(a, q('projectId=p&worktreeId=w')); await tick()
  streams.accept(b, q('projectId=p&worktreeId=w')); await tick()
  assert.equal(streams.viewers('U1'), 2)
  a.close(); await tick()
  assert.equal(streams.viewers('U1'), 1)
  b.close(); await tick()
  assert.equal(streams.viewers('U1'), 0)
})
