// scripts/simController.test.mjs — the sim client's view-state controller for one worktree (S1b-1), driven with
// fakes for the sim.* methods, the stream, the sim.device event and the decoder, and a fake clock: one test (or a
// few) per rule in the plan's controller list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSimController } from '../plugins/sim/client/controller.ts'

const flush = () => new Promise((r) => setImmediate(r))

const dev = (state, udid = 'U1') => ({ udid, name: 'iPhone 17', state, runtime: 'iOS 27.0', deviceType: 'iPhone 17' })
const toolError = (reason, message = `tool ${reason}`) => Object.assign(new Error(message), { code: 'TOOL_ERROR', details: { reason } })

function fakeClock() {
  let t = 0
  let next = 1
  const timers = new Map()
  return {
    now: () => t,
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { at: t + ms, fn }); return id },
    clearTimeout: (id) => { timers.delete(id) },
    pending: () => [...timers.values()].map((x) => x.at - t),
    advance(ms) {
      t += ms
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= t).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        due[1].fn()
      }
    }
  }
}

function fakeStream() {
  const l = { text: new Set(), binary: new Set(), close: new Set() }
  const s = {
    closed: false,
    onText: (f) => { l.text.add(f); return () => l.text.delete(f) },
    onBinary: (f) => { l.binary.add(f); return () => l.binary.delete(f) },
    onClose: (f) => { l.close.add(f); return () => l.close.delete(f) },
    // A real stream may report its own close: the controller must not take it for the server's
    close() { if (s.closed) return; s.closed = true; for (const f of [...l.close]) f({ code: 1000, reason: 'closed' }) },
    text: (t) => { for (const f of [...l.text]) f(t) },
    binary: (b) => { for (const f of [...l.binary]) f(b) },
    serverClose(code, reason = '') { s.closed = true; for (const f of [...l.close]) f({ code, reason }) }
  }
  return s
}

function chunk(flags, ts) {
  const out = new Uint8Array(14)
  const v = new DataView(out.buffer)
  v.setUint32(0, flags)
  v.setBigUint64(4, BigInt(ts))
  out[12] = 0x65; out[13] = 1
  return out
}

/** The Own fields of a state with no worktreeDevice answer behind it */
const NO_OWN = { own: false, sharedWith: 0, ownProblem: null, ownBusy: null, ownError: null }

const FORMAT = { type: 'format', codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' }

function setup({ status = { available: true }, device = dev('booted') } = {}) {
  const clock = fakeClock()
  const calls = []
  const api = {
    statusResult: status,
    deviceResult: device,
    bootResult: null,
    shutdownResult: null,
    setOwnResult: null,
    /** Merged into each worktreeDevice answer ({own, sharedWith, ownProblem}) */
    ownInfo: {},
    async status() { calls.push('status'); if (api.statusResult instanceof Error) throw api.statusResult; return api.statusResult },
    async worktreeDevice(wt) {
      calls.push(`worktreeDevice:${wt}`)
      if (api.deviceResult instanceof Error) throw api.deviceResult
      return { ...(api.deviceResult ? { udid: api.deviceResult.udid, device: api.deviceResult } : { udid: null, device: null }), ...api.ownInfo }
    },
    setOwn(wt, own) { calls.push(`setOwn:${wt}:${own}`); return new Promise((resolve, reject) => { api.setOwnResult = { resolve, reject } }) },
    boot(wt) { calls.push(`boot:${wt}`); return new Promise((resolve, reject) => { api.bootResult = { resolve, reject } }) },
    shutdown(wt) { calls.push(`shutdown:${wt}`); return new Promise((resolve, reject) => { api.shutdownResult = { resolve, reject } }) }
  }
  const streams = []
  const openStream = (wt) => { calls.push(`openStream:${wt}`); const s = fakeStream(); streams.push(s); return s }
  const deviceListeners = new Set()
  const decoders = []
  const createDecoder = ({ onFrame, onError }) => {
    const d = { configured: [], pushed: [], closed: false, onFrame, onError, configure: async (f) => { d.configured.push(f) }, push: (c) => d.pushed.push(c), close: () => { d.closed = true } }
    decoders.push(d)
    return d
  }
  const frames = []
  const c = createSimController({
    worktreeId: 'W1',
    api,
    openStream,
    onDeviceEvent: (f) => { deviceListeners.add(f); return () => deviceListeners.delete(f) },
    createDecoder,
    onFrame: (fr) => frames.push(fr),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  })
  const states = []
  c.subscribe(() => states.push(c.getState()))
  const deviceEvent = (udid, state) => { for (const f of [...deviceListeners]) f({ udid, state }) }
  const openCount = () => streams.filter((s) => !s.closed).length
  return { c, api, clock, calls, streams, decoders, frames, states, deviceEvent, deviceListeners, openCount, last: () => streams.at(-1) }
}

// --- start()

test('start: not available → unavailable with the problem', async () => {
  const t = setup({ status: { available: false, problem: 'Needs Xcode 27 or later' } })
  await t.c.start()
  assert.deepEqual(t.c.getState(), { kind: 'unavailable', problem: 'Needs Xcode 27 or later', device: null, busy: null , ...NO_OWN })
  assert.deepEqual(t.calls, ['status'])
})

test('start: no chosen device → noDevice; TOOL_ERROR off → off; TOOL_ERROR unavailable → unavailable', async () => {
  const a = setup({ device: null })
  await a.c.start()
  assert.equal(a.c.getState().kind, 'noDevice')
  const b = setup({ device: toolError('off') })
  await b.c.start()
  assert.equal(b.c.getState().kind, 'off')
  const c = setup({ device: toolError('unavailable', 'trek-sim gave up') })
  await c.c.start()
  assert.deepEqual(c.c.getState(), { kind: 'unavailable', problem: 'trek-sim gave up', device: null, busy: null , ...NO_OWN })
  const d = setup({ device: Object.assign(new Error('Unknown worktree'), { code: 'NOT_FOUND' }) })
  await d.c.start()
  assert.equal(d.c.getState().kind, 'error')
  assert.equal(d.c.getState().message, 'Unknown worktree')
})

test('start: booted → connecting with the stream open for this worktree; booting → booting; otherwise shutdown', async () => {
  const a = setup()
  await a.c.start()
  assert.equal(a.c.getState().kind, 'connecting')
  assert.equal(a.c.getState().device.udid, 'U1')
  assert.deepEqual(a.calls, ['status', 'worktreeDevice:W1', 'openStream:W1'])
  assert.equal(a.openCount(), 1)
  const b = setup({ device: dev('booting') })
  await b.c.start()
  assert.equal(b.c.getState().kind, 'booting')
  assert.equal(b.streams.length, 0)
  for (const s of ['shutdown', 'shuttingDown', 'unknown']) {
    const c = setup({ device: dev(s) })
    await c.c.start()
    assert.equal(c.c.getState().kind, 'shutdown', s)
    assert.equal(c.streams.length, 0)
  }
})

// --- the stream

test('stream: format → decoder.configure and streaming; binary → decoder.push; frames reach onFrame', async () => {
  const t = setup()
  await t.c.start()
  const s = t.last()
  s.binary(chunk(1, 1)) // before format: still handed to the decoder (it drops until configured)
  s.text(JSON.stringify(FORMAT))
  const d = t.decoders[0]
  assert.deepEqual(d.configured, [{ codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' }])
  const st = t.c.getState()
  assert.equal(st.kind, 'streaming')
  assert.deepEqual(st.format, { codec: 'avc1.64002A', width: 590, height: 1278, udid: 'U1' })
  s.binary(chunk(1, 77))
  s.binary(chunk(0, 78))
  s.binary(new Uint8Array(3)) // too short: ignored
  s.text('not json') // ignored
  assert.deepEqual(d.pushed.map((c) => [c.key, c.timestampMicros]), [[true, 1], [true, 77], [false, 78]])
  d.onFrame('F')
  assert.deepEqual(t.frames, ['F'])
})

// --- close codes

test('close 4100 → noStream; nothing reopens', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4100, 'no such stream')
  await flush()
  assert.equal(t.c.getState().kind, 'noStream')
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)
  assert.equal(t.decoders[0].closed, true)
})

test('close 4004 not booted / stream ended / trek-sim restarted → re-check the device: shutdown or booting', async () => {
  for (const [reason, state, kind] of [['not booted', 'shutdown', 'shutdown'], ['stream ended', 'booting', 'booting'], ['trek-sim restarted', 'shutdown', 'shutdown']]) {
    const t = setup()
    await t.c.start()
    t.api.deviceResult = dev(state)
    t.last().serverClose(4004, reason)
    await flush()
    assert.equal(t.c.getState().kind, kind, reason)
    assert.equal(t.calls.filter((c) => c.startsWith('worktreeDevice')).length, 2)
    t.clock.advance(60_000)
    assert.equal(t.streams.length, 1)
  }
})

test('close 4004 with the device still booted → reopen after 1 s, 2 s, 5 s … capped at 30 s; a long stream resets it', async () => {
  const t = setup()
  await t.c.start()
  const delays = []
  for (let i = 0; i < 8; i++) {
    t.last().serverClose(4004, 'stream ended')
    await flush()
    assert.equal(t.c.getState().kind, 'connecting')
    assert.equal(t.openCount(), 0)
    const [d] = t.clock.pending()
    delays.push(d)
    t.clock.advance(d)
    assert.equal(t.openCount(), 1)
  }
  assert.deepEqual(delays, [1000, 2000, 5000, 10_000, 20_000, 30_000, 30_000, 30_000])
  // streaming for a while, then it ends: back to 1 s
  t.last().text(JSON.stringify(FORMAT))
  t.clock.advance(15_000)
  t.last().serverClose(4004, 'stream ended')
  await flush()
  assert.deepEqual(t.clock.pending(), [1000])
})

test('close 4005 → status() again: unavailable or off', async () => {
  const a = setup()
  await a.c.start()
  a.api.statusResult = { available: false, problem: 'trek-sim stopped' }
  a.last().serverClose(4005, 'trek-sim stopped')
  await flush()
  assert.deepEqual(a.c.getState(), { kind: 'unavailable', problem: 'trek-sim stopped', device: null, busy: null , ...NO_OWN })
  assert.equal(a.calls.filter((c) => c === 'status').length, 2)

  const b = setup()
  await b.c.start()
  b.api.deviceResult = toolError('off')
  b.last().serverClose(4005, 'the iOS Simulator plugin is off for this project')
  await flush()
  assert.equal(b.c.getState().kind, 'off')
  b.clock.advance(60_000)
  assert.equal(b.streams.length, 1)
})

test('close 4003 → error "Not signed in to this server"', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4003, 'bad token')
  await flush()
  assert.equal(t.c.getState().kind, 'error')
  assert.equal(t.c.getState().message, 'Not signed in to this server')
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)
})

test('close 4101 (before or after open) → error "Not connected to the server"; retry() starts again', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4101, 'not connected')
  await flush()
  assert.equal(t.c.getState().kind, 'error')
  assert.equal(t.c.getState().message, 'Not connected to the server')
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)
  await t.c.retry()
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.streams.length, 2)
  assert.equal(t.openCount(), 1)
})

test('close 1001 / 1006 / 1012 → reconnecting (connecting, last frame kept); refresh() reopens at once', async () => {
  for (const code of [1001, 1006, 1012]) {
    const t = setup()
    await t.c.start()
    t.last().text(JSON.stringify(FORMAT))
    t.last().serverClose(code, '')
    await flush()
    assert.equal(t.c.getState().kind, 'connecting', String(code))
    assert.equal(t.openCount(), 0)
    // the window's onChanged → refresh(): a fresh check and the stream again, the back-off retry cancelled
    await t.c.refresh()
    assert.equal(t.streams.length, 2)
    assert.equal(t.openCount(), 1)
    assert.deepEqual(t.clock.pending(), [])
  }
})

test('close 1006 without onChanged → back-off retries (1 s, 2 s, 5 s …) re-check and reopen', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(1006, '')
  await flush()
  assert.deepEqual(t.clock.pending(), [1000])
  t.api.statusResult = new Error('not connected to the server') // still down when the first retry runs
  t.clock.advance(1000)
  await flush()
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.streams.length, 1)
  assert.deepEqual(t.clock.pending(), [2000])
  t.api.statusResult = { available: true }
  t.clock.advance(2000)
  await flush()
  assert.equal(t.streams.length, 2)
  assert.equal(t.openCount(), 1)
  assert.equal(t.calls.filter((c) => c === 'status').length, 3)
})

test('close 4101 plugin turned off → off; refresh() decides again', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4101, 'plugin turned off')
  await flush()
  assert.equal(t.c.getState().kind, 'off')
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)
})

test('close 1011 or another code → error with the reason', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(1011, 'the stream failed to start')
  await flush()
  assert.equal(t.c.getState().kind, 'error')
  assert.equal(t.c.getState().message, 'The simulator stream closed: the stream failed to start')
  const u = setup()
  await u.c.start()
  u.last().serverClose(4999, '')
  await flush()
  assert.equal(u.c.getState().message, 'The simulator stream closed (4999)')
})

// --- sim.device

test('sim.device: another udid is ignored; booted while not streaming opens the stream; leaving booted closes it', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  t.deviceEvent('OTHER', 'booted')
  assert.equal(t.c.getState().kind, 'shutdown')
  assert.equal(t.streams.length, 0)
  t.deviceEvent('U1', 'booting')
  assert.equal(t.c.getState().kind, 'booting')
  assert.equal(t.c.getState().device.state, 'booting')
  t.deviceEvent('U1', 'booted')
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.openCount(), 1)
  t.deviceEvent('U1', 'booted') // again: still one stream
  assert.equal(t.streams.length, 1)
  t.last().text(JSON.stringify(FORMAT))
  t.deviceEvent('U1', 'shuttingDown')
  assert.equal(t.c.getState().kind, 'shutdown')
  assert.equal(t.openCount(), 0)
  assert.equal(t.decoders[0].closed, true)
  t.deviceEvent('U1', 'shutdown')
  assert.equal(t.c.getState().kind, 'shutdown')
  // the stream's own close report after the controller closed it changes nothing
  await flush()
  assert.equal(t.c.getState().kind, 'shutdown')
})

test('sim.device booted cuts short a pending reopen; noDevice/off/noStream ignore events', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4004, 'stream ended')
  await flush()
  assert.equal(t.clock.pending().length, 1)
  t.deviceEvent('U1', 'booted')
  assert.equal(t.openCount(), 1)
  assert.deepEqual(t.clock.pending(), [])

  const n = setup()
  await n.c.start()
  n.last().serverClose(4100, '')
  await flush()
  n.deviceEvent('U1', 'booted')
  assert.equal(n.c.getState().kind, 'noStream')
  assert.equal(n.streams.length, 1)
})

// --- boot() / shutdown()

test('boot(): booting, then the stream once it resolves (asking the server when no booted event came); an error is shown as error{message}', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const p = t.c.boot()
  assert.equal(t.c.getState().kind, 'booting')
  assert.equal(t.c.getState().busy, 'boot')
  assert.deepEqual(t.calls.at(-1), 'boot:W1')
  t.api.deviceResult = dev('booted')
  t.api.bootResult.resolve({})
  await p
  assert.equal(t.calls.at(-2), 'worktreeDevice:W1')
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.c.getState().busy, null)
  assert.equal(t.openCount(), 1)

  const e = setup({ device: dev('shutdown') })
  await e.c.start()
  const q = e.c.boot()
  e.api.bootResult.reject(toolError('timeout', 'Booting took too long'))
  await q
  assert.deepEqual(e.c.getState(), { kind: 'error', message: 'Booting took too long', device: dev('shutdown'), busy: null , ...NO_OWN })
})

test('boot() racing a booted event still opens one stream', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const p = t.c.boot()
  t.deviceEvent('U1', 'booted')
  t.api.bootResult.resolve({})
  await p
  assert.equal(t.streams.length, 1)
  assert.equal(t.openCount(), 1)
})

test('shutdown(): closes the stream, then shutdown; an error is shown as error{message}', async () => {
  const t = setup()
  await t.c.start()
  const p = t.c.shutdown()
  assert.equal(t.openCount(), 0)
  assert.equal(t.c.getState().busy, 'shutdown')
  assert.equal(t.calls.at(-1), 'shutdown:W1')
  t.api.shutdownResult.resolve({})
  await p
  assert.equal(t.c.getState().kind, 'shutdown')
  assert.equal(t.c.getState().busy, null)

  const e = setup()
  await e.c.start()
  const q = e.c.shutdown()
  e.api.shutdownResult.reject(Object.assign(new Error('Not booted'), { code: 'CONFLICT', details: { reason: 'bad-state' } }))
  await q
  assert.equal(e.c.getState().kind, 'error')
  assert.equal(e.c.getState().message, 'Not booted')
})

// --- refresh() / stop()

test('refresh() re-runs start(); a stale start result is dropped', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  t.api.deviceResult = dev('booted')
  await t.c.refresh()
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.calls.filter((c) => c === 'status').length, 2)
  // a refresh while streaming keeps the open stream
  await t.c.refresh()
  assert.equal(t.streams.length, 1)

  const s = setup({ device: dev('shutdown') })
  const first = s.c.start()
  s.api.deviceResult = dev('booting')
  const second = s.c.refresh()
  await Promise.all([first, second])
  assert.equal(s.c.getState().kind, 'booting')
})

test('stop() closes the stream, cancels timers and ignores later events and results', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(4004, 'stream ended')
  await flush()
  assert.equal(t.clock.pending().length, 1)
  t.c.stop()
  assert.deepEqual(t.clock.pending(), [])
  assert.equal(t.deviceListeners.size, 0)
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)

  const u = setup()
  await u.c.start()
  const s = u.last()
  u.c.stop()
  assert.equal(s.closed, true)
  assert.equal(u.decoders[0].closed, true)
  // a start still in flight when stopped opens nothing
  const v = setup()
  const p = v.c.start()
  v.c.stop()
  await p
  assert.equal(v.streams.length, 0)
})

// --- one stream at most

test('never more than one stream open at a time', async () => {
  const t = setup()
  let max = 0
  const track = () => { max = Math.max(max, t.openCount()) }
  t.c.subscribe(track)
  await t.c.start()
  t.deviceEvent('U1', 'booted')
  await t.c.refresh()
  await t.c.retry()
  t.last().serverClose(4004, 'trek-sim restarted')
  await flush()
  t.deviceEvent('U1', 'booted')
  t.clock.advance(60_000)
  const p = t.c.boot()
  t.api.bootResult.resolve({})
  await p
  track()
  assert.equal(max, 1)
  assert.equal(t.openCount(), 1)
})

// --- the decoder

test('decoder unsupported → unsupported and the stream closed; another decode error reopens after a back-off', async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  t.decoders[0].onError('unsupported')
  assert.equal(t.c.getState().kind, 'unsupported')
  assert.equal(t.openCount(), 0)
  t.clock.advance(60_000)
  assert.equal(t.streams.length, 1)

  const e = setup()
  await e.c.start()
  e.last().text(JSON.stringify(FORMAT))
  e.decoders[0].onError('EncodingError: bad bitstream')
  assert.equal(e.c.getState().kind, 'connecting')
  assert.equal(e.openCount(), 0)
  assert.deepEqual(e.clock.pending(), [1000])
  e.clock.advance(1000)
  assert.equal(e.openCount(), 1)
  // a late error from the old decoder changes nothing
  e.decoders[0].onError('late')
  assert.equal(e.openCount(), 1)
})

test('subscribe returns its unsubscribe', async () => {
  const t = setup()
  let n = 0
  const off = t.c.subscribe(() => n++)
  await t.c.start()
  const seen = n
  assert.ok(seen > 0)
  off()
  t.deviceEvent('U1', 'shutdown')
  assert.equal(n, seen)
})

// --- review fixes

test('no WebCodecs (the real decoder, VideoDecoder undefined) → unsupported, never streaming', async () => {
  const { createDecoder } = await import('../plugins/sim/client/decoder.ts')
  const t = setup()
  // a controller with the real decoder and nothing to decode with
  const clock = fakeClock()
  const streams = []
  const c = createSimController({
    worktreeId: 'W1',
    api: t.api,
    openStream: () => { const s = fakeStream(); streams.push(s); return s },
    onDeviceEvent: () => () => {},
    createDecoder: (d) => createDecoder({ VideoDecoder: undefined, EncodedVideoChunk: undefined, ...d }),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  })
  const kinds = []
  c.subscribe(() => kinds.push(c.getState().kind))
  await c.start()
  streams[0].text(JSON.stringify(FORMAT))
  await flush()
  assert.equal(c.getState().kind, 'unsupported')
  assert.equal(kinds.includes('streaming'), false)
  assert.equal(streams[0].closed, true)
})

test('streaming: hasFrame false until the first decoded frame, then one update', async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  assert.equal(t.c.getState().hasFrame, false)
  const before = t.states.length
  t.decoders[0].onFrame({ close() {} })
  assert.equal(t.c.getState().hasFrame, true)
  assert.equal(t.states.length, before + 1)
  t.decoders[0].onFrame({ close() {} })
  assert.equal(t.states.length, before + 1)
  // a new format keeps the picture
  t.last().text(JSON.stringify({ ...FORMAT, codec: 'avc1.640028' }))
  assert.equal(t.c.getState().hasFrame, true)
})

test('a frame nobody takes is closed: from a stale stream, without onFrame, or when onFrame throws', async () => {
  const frame = () => { const f = { closed: false, close() { f.closed = true } }; return f }
  const t = setup()
  await t.c.start()
  const old = t.decoders[0]
  t.c.stop()
  const a = frame()
  old.onFrame(a)
  assert.equal(a.closed, true)
  assert.deepEqual(t.frames, [])

  const clock = fakeClock()
  const decs = []
  const mk = (onFrame) => createSimController({
    worktreeId: 'W1', api: setup().api, openStream: () => fakeStream(), onDeviceEvent: () => () => {},
    createDecoder: (d) => { const x = { ...d, configure: async () => {}, push() {}, close() {} }; decs.push(x); return x },
    onFrame, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
  })
  const none = mk(undefined)
  await none.start()
  const b = frame()
  decs.at(-1).onFrame(b)
  assert.equal(b.closed, true)
  const throwing = mk(() => { throw new Error('draw failed') })
  await throwing.start()
  const c = frame()
  decs.at(-1).onFrame(c)
  assert.equal(c.closed, true)
})

test('boot resolving after the plugin turned off changes nothing', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const p = t.c.boot()
  t.api.deviceResult = toolError('off')
  await t.c.refresh()
  assert.equal(t.c.getState().kind, 'off')
  t.api.bootResult.resolve({})
  await p
  assert.equal(t.c.getState().kind, 'off')
  assert.equal(t.c.getState().busy, null)
  assert.equal(t.streams.length, 0)
})

test('refresh during shutdown: the late shutdown answer re-checks, so its stream is closed', async () => {
  const t = setup()
  await t.c.start()
  const p = t.c.shutdown()
  await t.c.refresh() // the device is still booted: a stream again
  assert.equal(t.openCount(), 1)
  t.api.deviceResult = dev('shutdown')
  t.api.shutdownResult.resolve({})
  await p
  assert.equal(t.c.getState().kind, 'shutdown')
  assert.equal(t.c.getState().busy, null)
  assert.equal(t.openCount(), 0)
})

test('shutdown success cancels a pending reopen and closes a stream a booted event opened', async () => {
  const t = setup()
  await t.c.start()
  const p = t.c.shutdown()
  t.api.shutdownResult.resolve({})
  await p
  assert.equal(t.openCount(), 0)
  assert.deepEqual(t.clock.pending(), [])
  assert.equal(t.c.getState().device.state, 'shutdown')
})

test('a device event that acts drops an older check still in flight', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const p = t.c.refresh() // will answer 'shutdown'
  t.deviceEvent('U1', 'booted')
  await p
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.openCount(), 1)
})

test('openStream or the decoder throwing → error, nothing left open', async () => {
  const t = setup()
  const c = createSimController({
    worktreeId: 'W1', api: t.api, openStream: () => { throw new Error('no stream API') }, onDeviceEvent: () => () => {},
    createDecoder: () => { throw new Error('x') }, now: t.clock.now, setTimeout: t.clock.setTimeout, clearTimeout: t.clock.clearTimeout
  })
  await c.start()
  assert.deepEqual([c.getState().kind, c.getState().message], ['error', 'no stream API'])
  const streams = []
  const d = createSimController({
    worktreeId: 'W1', api: t.api, openStream: () => { const s = fakeStream(); streams.push(s); return s }, onDeviceEvent: () => () => {},
    createDecoder: () => { throw new Error('decoder broke') }, now: t.clock.now, setTimeout: t.clock.setTimeout, clearTimeout: t.clock.clearTimeout
  })
  await d.start()
  assert.deepEqual([d.getState().kind, d.getState().message], ['error', 'decoder broke'])
  assert.equal(streams[0].closed, true)
})

test('3 decode failures in a row with no frame → error; a frame between resets the count', async () => {
  const t = setup()
  await t.c.start()
  for (let i = 0; i < 2; i++) {
    t.last().text(JSON.stringify(FORMAT))
    t.decoders.at(-1).onError('EncodingError')
    t.clock.advance(t.clock.pending()[0])
  }
  t.last().text(JSON.stringify(FORMAT))
  t.decoders.at(-1).onFrame({ close() {} })
  t.decoders.at(-1).onError('EncodingError') // 1 since the frame
  assert.equal(t.c.getState().kind, 'connecting')
  t.clock.advance(t.clock.pending()[0])
  t.decoders.at(-1).onError('EncodingError') // 2
  assert.equal(t.c.getState().kind, 'connecting')
  t.clock.advance(t.clock.pending()[0])
  t.decoders.at(-1).onError('EncodingError')
  assert.deepEqual([t.c.getState().kind, t.c.getState().message], ['error', "Couldn't decode the simulator stream"])
  assert.equal(t.openCount(), 0)
  assert.deepEqual(t.clock.pending(), [])
})

test('shuttingDown shows as shutdown with the device state, and Boot does nothing then', async () => {
  const t = setup({ device: dev('shuttingDown') })
  await t.c.start()
  assert.equal(t.c.getState().kind, 'shutdown')
  assert.equal(t.c.getState().device.state, 'shuttingDown')
  await t.c.boot()
  assert.equal(t.calls.some((c) => c.startsWith('boot')), false)
})

test('a second Boot or Shut down while one is in flight does nothing (double-click)', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const p = t.c.boot()
  await t.c.boot()
  await t.c.shutdown()
  assert.deepEqual(t.calls.filter((c) => c.startsWith('boot') || c.startsWith('shutdown')), ['boot:W1'])
  assert.equal(t.c.getState().busy, 'boot')
  t.api.bootResult.resolve({})
  await p
  await flush()
  const q = t.c.shutdown()
  await t.c.shutdown()
  await t.c.boot()
  assert.deepEqual(t.calls.filter((c) => c.startsWith('boot') || c.startsWith('shutdown')), ['boot:W1', 'shutdown:W1'])
  t.api.shutdownResult.resolve({})
  await q
  assert.equal(t.c.getState().busy, null)
})

test('refresh while streaming: a passing worktreeDevice failure keeps the stream; off tears it down', async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  t.api.deviceResult = Object.assign(new Error('not connected to the server'), { code: 'NOT_CONNECTED' })
  await t.c.refresh()
  assert.equal(t.c.getState().kind, 'streaming')
  assert.equal(t.openCount(), 1)
  t.api.deviceResult = toolError('off')
  await t.c.refresh()
  assert.equal(t.c.getState().kind, 'off')
  assert.equal(t.openCount(), 0)
})

test('a close clears the streaming time: a short stream after a long one does not reset the back-off', async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  t.clock.advance(15_000)
  t.last().serverClose(4004, 'stream ended') // long: 1 s
  await flush()
  assert.deepEqual(t.clock.pending(), [1000])
  t.clock.advance(1000)
  t.last().serverClose(4004, 'stream ended') // short, no format: 2 s
  await flush()
  t.clock.advance(15_000) // time passing while closed doesn't count as streaming
  assert.equal(t.openCount(), 1)
  t.last().serverClose(4004, 'stream ended')
  await flush()
  assert.deepEqual(t.clock.pending(), [5000])
})

test('Boot and Shut down supersede a check in flight: its stale answer is ignored', async () => {
  const t = setup({ device: dev('shutdown') })
  await t.c.start()
  const r = t.c.refresh() // will answer 'shutdown'
  const kinds = []
  t.c.subscribe(() => kinds.push(t.c.getState().kind))
  const p = t.c.boot()
  await r
  assert.equal(t.c.getState().kind, 'booting')
  assert.deepEqual(kinds, ['booting'])
  t.api.bootResult.resolve({})
  t.deviceEvent('U1', 'booted')
  await p

  const u = setup()
  await u.c.start()
  const r2 = u.c.refresh() // will answer 'booted': would reopen the stream
  const q = u.c.shutdown()
  await r2
  assert.equal(u.openCount(), 0)
  assert.equal(u.c.getState().busy, 'shutdown')
  u.api.shutdownResult.resolve({})
  await q
})

// --- final review

test("close 4101 'renderer not reading' → reconnect with the back-off, not an error", async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  t.last().serverClose(4101, 'renderer not reading')
  await flush()
  assert.equal(t.c.getState().kind, 'connecting')
  assert.deepEqual(t.clock.pending(), [1000])
  t.clock.advance(1000)
  await flush()
  assert.equal(t.streams.length, 2)
  assert.equal(t.openCount(), 1)
})

test('a stream that never opened (1006 connection failed) retries with the back-off', async () => {
  const t = setup()
  await t.c.start()
  t.last().serverClose(1006, 'connection failed')
  await flush()
  assert.equal(t.c.getState().kind, 'connecting')
  t.clock.advance(1000)
  await flush()
  assert.equal(t.openCount(), 1)
})

test('noDevice → a device chosen in Settings → refresh() streams it', async () => {
  const t = setup({ device: null })
  await t.c.start()
  assert.equal(t.c.getState().kind, 'noDevice')
  t.api.deviceResult = dev('booted', 'U2')
  await t.c.refresh()
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.c.getState().device.udid, 'U2')
  assert.equal(t.openCount(), 1)
})

test('device A booted → device B booted: the stream switches to B; B shut down closes it; events follow B', async () => {
  const t = setup()
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  const a = t.last()
  t.api.deviceResult = dev('booted', 'U2')
  await t.c.refresh()
  assert.equal(a.closed, true)
  assert.equal(t.streams.length, 2)
  assert.equal(t.openCount(), 1)
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.c.getState().device.udid, 'U2')
  t.deviceEvent('U1', 'shutdown') // the old device: ignored
  assert.equal(t.openCount(), 1)

  const u = setup()
  await u.c.start()
  u.api.deviceResult = dev('shutdown', 'U2')
  await u.c.refresh()
  assert.equal(u.openCount(), 0)
  assert.equal(u.c.getState().kind, 'shutdown')
  assert.equal(u.c.getState().device.udid, 'U2')
})

// --- input (S2)

function sendable(s) {
  s.sent = []
  s.send = (text) => { if (!s.closed) s.sent.push(text) }
  return s
}

test('input: dropped unless streaming with a frame; then sent as JSON on the open stream', async () => {
  const t = setup()
  const msg = { t: 'button', name: 'home' }
  t.c.input(msg) // nothing open yet
  await t.c.start()
  const s = sendable(t.last())
  t.c.input(msg) // connecting
  s.text(JSON.stringify(FORMAT))
  t.c.input(msg) // streaming, no frame yet
  assert.deepEqual(s.sent, [])
  t.decoders[0].onFrame({ close() {} })
  t.c.input(msg)
  t.c.input({ t: 'touch', phase: 'down', x: 0.5, y: 0.25 })
  assert.deepEqual(s.sent.map((x) => JSON.parse(x)), [msg, { t: 'touch', phase: 'down', x: 0.5, y: 0.25 }])
  // The stream drops: reconnecting, input dropped again
  s.serverClose(1006)
  t.c.input(msg)
  assert.equal(s.sent.length, 2)
})

test('input: a stream whose send throws does not throw out of input()', async () => {
  const t = setup()
  await t.c.start()
  const s = t.last()
  s.send = () => { throw new Error('closed') }
  s.text(JSON.stringify(FORMAT))
  t.decoders[0].onFrame({ close() {} })
  assert.doesNotThrow(() => t.c.input({ t: 'button', name: 'home' }))
})

test('a format with a new size (rotation) reconfigures the decoder and updates the format; the picture stays', async () => {
  const t = setup()
  await t.c.start()
  const s = sendable(t.last())
  s.text(JSON.stringify(FORMAT))
  t.decoders[0].onFrame({ close() {} })
  const rotated = { ...FORMAT, width: 1278, height: 590 }
  s.text(JSON.stringify(rotated))
  const d = t.decoders[0]
  assert.equal(t.decoders.length, 1, 'same decoder, reconfigured')
  assert.deepEqual(d.configured.at(-1), { codec: FORMAT.codec, width: 1278, height: 590, udid: 'U1' })
  const st = t.c.getState()
  assert.equal(st.kind, 'streaming')
  assert.deepEqual([st.format.width, st.format.height], [1278, 590])
  assert.equal(st.hasFrame, true)
  assert.equal(t.openCount(), 1, 'the stream stays open')
  // input still flows
  t.c.input({ t: 'rotate', to: 'portrait' })
  assert.equal(s.sent.length, 1)
})

// --- Own simulator (S3)

test('own: each worktreeDevice answer sets own, sharedWith and ownProblem on the state', async () => {
  const t = setup()
  t.api.ownInfo = { own: false, sharedWith: 2 }
  await t.c.start()
  assert.equal(t.c.getState().own, false)
  assert.equal(t.c.getState().sharedWith, 2)
  assert.equal(t.c.getState().ownProblem, null)
  t.api.ownInfo = { own: true, sharedWith: 0 }
  await t.c.refresh()
  assert.equal(t.c.getState().own, true)
  assert.equal(t.c.getState().sharedWith, 0)
  // No device: the problem still shows (the toggle explains itself)
  const n = setup({ device: null })
  n.api.ownInfo = { own: false, sharedWith: 0, ownProblem: "Choose the repository's simulator first" }
  await n.c.start()
  assert.equal(n.c.getState().kind, 'noDevice')
  assert.equal(n.c.getState().ownProblem, "Choose the repository's simulator first")
  // Off and unavailable forget them
  n.api.deviceResult = toolError('off')
  await n.c.refresh()
  assert.equal(n.c.getState().ownProblem, null)
})

test('setOwn: busy while pending, a second call ignored; success re-checks and the column moves to the new device', async () => {
  const t = setup({ device: dev('booted', 'U1') })
  t.api.ownInfo = { own: false, sharedWith: 1 }
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  assert.equal(t.c.getState().kind, 'streaming')
  const first = t.last()
  const p = t.c.setOwn(true)
  assert.equal(t.c.getState().ownBusy, 'on')
  void t.c.setOwn(true)
  void t.c.setOwn(false)
  assert.equal(t.calls.filter((c) => c.startsWith('setOwn')).length, 1)
  assert.ok(t.calls.includes('setOwn:W1:true'))
  // The new own device: fresh, shut down
  t.api.deviceResult = dev('shutdown', 'U2')
  t.api.ownInfo = { own: true, sharedWith: 0 }
  t.api.setOwnResult.resolve({ udid: 'U2', device: dev('shutdown', 'U2'), own: true, sharedWith: 0 })
  await p
  const s = t.c.getState()
  assert.equal(s.ownBusy, null)
  assert.equal(s.own, true)
  assert.equal(s.sharedWith, 0)
  assert.equal(s.device.udid, 'U2')
  assert.equal(s.kind, 'shutdown')
  assert.ok(first.closed, "the old device's stream closed")
  assert.equal(t.openCount(), 0)
})

test('setOwn: a udid change to a booted device closes the old stream and opens a new one', async () => {
  const t = setup({ device: dev('booted', 'U1') })
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  const first = t.last()
  const p = t.c.setOwn(true)
  t.api.deviceResult = dev('booted', 'U2')
  t.api.ownInfo = { own: true, sharedWith: 0 }
  t.api.setOwnResult.resolve({})
  await p
  assert.ok(first.closed)
  assert.equal(t.streams.length, 2)
  assert.equal(t.openCount(), 1)
  assert.equal(t.c.getState().kind, 'connecting')
  assert.equal(t.c.getState().device.udid, 'U2')
  // The old device's events no longer move the column
  t.deviceEvent('U1', 'shutdown')
  assert.equal(t.c.getState().kind, 'connecting')
})

test('setOwn: off → Deleting; back on the repository device', async () => {
  const t = setup({ device: dev('shutdown', 'U2') })
  t.api.ownInfo = { own: true, sharedWith: 0 }
  await t.c.start()
  const p = t.c.setOwn(false)
  assert.equal(t.c.getState().ownBusy, 'off')
  assert.ok(t.calls.includes('setOwn:W1:false'))
  t.api.deviceResult = dev('booted', 'U1')
  t.api.ownInfo = { own: false, sharedWith: 3 }
  t.api.setOwnResult.resolve({})
  await p
  assert.equal(t.c.getState().own, false)
  assert.equal(t.c.getState().sharedWith, 3)
  assert.equal(t.c.getState().device.udid, 'U1')
  assert.equal(t.openCount(), 1)
})

test('setOwn: a failure sets ownError and clears busy; the stream stays; a later successful check clears it', async () => {
  const t = setup({ device: dev('booted', 'U1') })
  await t.c.start()
  t.last().text(JSON.stringify(FORMAT))
  const p = t.c.setOwn(true)
  t.api.setOwnResult.reject(new Error("Couldn't create the simulator"))
  await p
  const s = t.c.getState()
  assert.equal(s.ownBusy, null)
  assert.equal(s.ownError, "Couldn't create the simulator")
  assert.equal(s.kind, 'streaming')
  assert.equal(t.openCount(), 1)
  // A new attempt is allowed; it clears the old error
  const q = t.c.setOwn(true)
  assert.equal(t.c.getState().ownBusy, 'on')
  assert.equal(t.c.getState().ownError, null)
  t.api.setOwnResult.reject(new Error('again'))
  await q
  assert.equal(t.c.getState().ownError, 'again')
  // A check keeps it; a successful setOwn clears it
  await t.c.refresh()
  assert.equal(t.c.getState().ownError, 'again')
  const r = t.c.setOwn(true)
  t.api.setOwnResult.resolve({})
  await r
  assert.equal(t.c.getState().ownError, null)
})

test('setOwn: a failure re-checks the device (it may have changed anyway)', async () => {
  const t = setup({ device: dev('shutdown', 'U1') })
  await t.c.start()
  const p = t.c.setOwn(true)
  // The server made the device, then the request failed (it timed out here)
  t.api.deviceResult = dev('shutdown', 'U2')
  t.api.ownInfo = { own: true, sharedWith: 0 }
  const before = t.calls.filter((c) => c.startsWith('worktreeDevice')).length
  t.api.setOwnResult.reject(new Error('timed out'))
  await p
  await flush()
  assert.equal(t.calls.filter((c) => c.startsWith('worktreeDevice')).length, before + 1)
  assert.equal(t.c.getState().device.udid, 'U2')
  assert.equal(t.c.getState().own, true)
  assert.equal(t.c.getState().ownError, 'timed out', 'the error stays visible')
})

test('setOwn and Boot / Shut down exclude each other; input is dropped while Own changes', async () => {
  const t = setup({ device: dev('shutdown', 'U1') })
  await t.c.start()
  const b = t.c.boot()
  await t.c.setOwn(true)
  assert.ok(!t.calls.some((c) => c.startsWith('setOwn')), 'no setOwn while a Boot is in flight')
  assert.equal(t.c.getState().ownBusy, null)
  t.deviceEvent('U1', 'booted')
  t.api.bootResult.resolve({})
  await b

  const u = setup({ device: dev('booted', 'U1') })
  await u.c.start()
  u.last().text(JSON.stringify(FORMAT))
  const sent = []
  u.last().send = (m) => sent.push(m)
  u.decoders.at(-1).onFrame({ close() {} })
  assert.equal(u.c.getState().hasFrame, true)
  u.c.input({ t: 'button', name: 'home' })
  assert.equal(sent.length, 1)
  const p = u.c.setOwn(true)
  u.c.input({ t: 'button', name: 'home' })
  assert.equal(sent.length, 1, 'input dropped while Own changes')
  await u.c.boot()
  await u.c.shutdown()
  assert.ok(!u.calls.some((c) => c.startsWith('boot') || c.startsWith('shutdown')), 'no Boot or Shut down while Own changes')
  u.api.setOwnResult.resolve({})
  await p
})

test('recheck: one worktreeDevice call (no status), e.g. for another worktree\'s owned event', async () => {
  const t = setup()
  t.api.ownInfo = { own: false, sharedWith: 1 }
  await t.c.start()
  t.api.ownInfo = { own: false, sharedWith: 2 }
  const before = t.calls.length
  await t.c.recheck()
  assert.deepEqual(t.calls.slice(before), ['worktreeDevice:W1'])
  assert.equal(t.c.getState().sharedWith, 2)
  assert.equal(t.openCount(), 1, 'the stream stays')
})

test('setOwn: nothing after stop(); not before start()', async () => {
  const t = setup()
  await t.c.setOwn(true)
  assert.ok(!t.calls.some((c) => c.startsWith('setOwn')))
  await t.c.start()
  const p = t.c.setOwn(true)
  t.c.stop()
  const before = t.calls.length
  t.api.setOwnResult.resolve({})
  await p
  assert.equal(t.calls.length, before, 'no re-check after stop')
})
