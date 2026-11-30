// scripts/v2stream.test.mjs — the main-process plugin stream relay (src/main/v2stream.ts) with a fake WebSocket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createStreamRelay } from '../src/main/v2stream.ts'
import { STREAM_HIGH_WATER } from '../src/main/streamRelayRules.ts'
import { MAX_SOCKETS_PER_OWNER } from '../src/main/v2relayRules.ts'
import { SERVER_REMOVED_MESSAGE } from '../src/shared/client/index.ts'

/** Dispatches the same events v2relay listens for (addEventListener: open, message, error, close). */
class FakeSocket {
  static all = []
  constructor(url) {
    this.url = url
    this.binaryType = 'blob'
    this.sent = []
    this.readyState = 0
    this.closed = null
    this.listeners = {}
    FakeSocket.all.push(this)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  dispatch(type, event) {
    for (const fn of this.listeners[type] ?? []) fn(event)
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('not open')
    this.sent.push(data)
  }
  close(code, reason) {
    this.closed = { code, reason }
    this.readyState = 2
  }
  emitOpen() {
    this.readyState = 1
    this.dispatch('open', {})
  }
  emitMessage(data) {
    this.dispatch('message', { data })
  }
  emitError() {
    this.dispatch('error', {})
  }
  emitClose(code, reason) {
    this.readyState = 3
    this.dispatch('close', { code, reason })
  }
}

function setup({ entries = { s1: 'ws://127.0.0.1:4100' }, tokens = { s1: 'T' } } = {}) {
  FakeSocket.all = []
  const events = []
  const watched = []
  const dead = new Set()
  let n = 0
  const relay = createStreamRelay({
    WebSocket: FakeSocket,
    entries: {
      get: (id) => (id in entries ? { url: entries[id] } : undefined),
      removing: () => false,
      token: async (id) => tokens[id] ?? null
    },
    send: (owner, event) => events.push({ owner, ...event }),
    alive: (owner) => !dead.has(owner),
    watch: (owner) => watched.push(owner),
    newId: () => `sock${++n}`
  })
  return { relay, events, watched, dead, entries }
}

const req = (over = {}) => ({ serverEntryId: 's1', path: '/sim/stream', query: 'worktreeId=w&projectId=p', ...over })
const key = (len) => {
  const b = new Uint8Array(len)
  b[3] = 1
  return b
}

test('open builds the stream URL from the entry and the path, with arraybuffer binary', async () => {
  const { relay, watched } = setup()
  const owner = {}
  const res = await relay.open(owner, req())
  assert.deepEqual(res, { ok: true, socketId: 'sock1' })
  assert.equal(FakeSocket.all.length, 1)
  assert.equal(FakeSocket.all[0].url, 'ws://127.0.0.1:4100/sim/stream?projectId=p&worktreeId=w')
  assert.equal(FakeSocket.all[0].binaryType, 'arraybuffer')
  await relay.open(owner, req())
  assert.deepEqual(watched, [owner]) // watched once per owner
})

test('the hello gets the stored token; other text passes unchanged; nothing is sent before open', async () => {
  const { relay, events } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  relay.send(owner, socketId, '{"type":"hello","protocol":2,"token":""}')
  assert.deepEqual(ws.sent, [])
  ws.emitOpen()
  assert.deepEqual(events.map((e) => e.type), ['open'])
  relay.send(owner, socketId, '{"type":"hello","protocol":2,"token":""}')
  relay.send(owner, socketId, '{"type":"ping"}')
  assert.deepEqual(JSON.parse(ws.sent[0]), { type: 'hello', protocol: 2, token: 'T' })
  assert.equal(ws.sent[1], '{"type":"ping"}')
  // Another window cannot send on it
  relay.send({}, socketId, '{"type":"ping"}')
  assert.equal(ws.sent.length, 2)
})

test('server text and binary reach the owner as text and Uint8Array', async () => {
  const { relay, events } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  ws.emitMessage('{"type":"welcome"}')
  ws.emitMessage(new Uint8Array([0, 0, 0, 1, 7, 8]).buffer)
  assert.deepEqual(events[1], { owner, socketId, type: 'text', data: '{"type":"welcome"}' })
  assert.equal(events[2].type, 'binary')
  assert.ok(events[2].data instanceof Uint8Array)
  assert.deepEqual([...events[2].data], [0, 0, 0, 1, 7, 8])
})

test('over the budget, deltas are dropped until a keyframe; acks free it', async () => {
  const { relay, events } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  const delta = new Uint8Array(64 * 1024)
  const count = STREAM_HIGH_WATER / delta.length
  for (let i = 0; i < count + 3; i++) ws.emitMessage(delta.slice().buffer)
  const binaries = () => events.filter((e) => e.type === 'binary').length
  assert.equal(binaries(), count)
  relay.ack(owner, socketId, STREAM_HIGH_WATER)
  ws.emitMessage(delta.slice().buffer)
  assert.equal(binaries(), count) // still waiting for a keyframe
  ws.emitMessage(key(16).buffer)
  ws.emitMessage(delta.slice().buffer)
  assert.equal(binaries(), count + 2)
  // An ack from another window or for a junk count changes nothing (no throw)
  relay.ack({}, socketId, 1)
  relay.ack(owner, socketId, 'x')
  relay.ack(owner, socketId, -5)
})

test('a bad path, bad query or unknown entry is refused with no socket made', async () => {
  const { relay } = setup()
  const owner = {}
  for (const path of ['/sim/../x', 'sim/stream', '/Sim/stream', '/sim/stream/x', '/sim/', '', 42]) {
    const res = await relay.open(owner, req({ path }))
    assert.equal(res.ok, false, String(path))
  }
  for (const query of ['1bad=x', `a=${'x'.repeat(600)}`, 7]) {
    const res = await relay.open(owner, req({ query }))
    assert.equal(res.ok, false, String(query))
  }
  assert.deepEqual(await relay.open(owner, req({ serverEntryId: 'nope' })), { ok: false, removed: true, reason: SERVER_REMOVED_MESSAGE })
  await assert.rejects(relay.open(owner, req({ serverEntryId: '' })))
  assert.equal(FakeSocket.all.length, 0)
})

test('Local with no token is refused as not running; a remote with no token opens with an empty token', async () => {
  const { relay } = setup({ entries: { local: 'ws://127.0.0.1:1', s2: 'wss://h' }, tokens: {} })
  const res = await relay.open({}, req({ serverEntryId: 'local' }))
  assert.deepEqual(res, { ok: false, removed: false, reason: 'The local server is not running' })
  assert.equal(FakeSocket.all.length, 0)
  const ok = await relay.open({}, req({ serverEntryId: 's2' }))
  assert.equal(ok.ok, true)
  assert.equal(FakeSocket.all[0].url, 'wss://h/sim/stream?projectId=p&worktreeId=w')
})

test('an entry re-pointed or a window gone while the token is read is refused', async () => {
  const { relay, entries, dead } = setup()
  const owner = {}
  const pending = relay.open(owner, req())
  entries.s1 = 'ws://elsewhere:1'
  assert.deepEqual(await pending, { ok: false, removed: false, reason: 'Server changed' })
  const owner2 = {}
  const p2 = relay.open(owner2, req())
  dead.add(owner2)
  assert.equal((await p2).ok, false)
  const owner3 = {}
  const p3 = relay.open(owner3, req())
  relay.ownerGone(owner3, 'window reloaded')
  assert.deepEqual(await p3, { ok: false, removed: false, reason: 'Window reloaded' })
  assert.equal(FakeSocket.all.length, 0)
})

test('the 17th stream of one owner is refused; ownerGone closes all of them silently', async () => {
  const { relay, events } = setup()
  const owner = {}
  for (let i = 0; i < MAX_SOCKETS_PER_OWNER; i++) assert.equal((await relay.open(owner, req())).ok, true)
  assert.deepEqual(await relay.open(owner, req()), { ok: false, removed: false, reason: 'Too many sockets for this window' })
  assert.equal((await relay.open({}, req())).ok, true) // another window is not counted
  relay.ownerGone(owner, 'window closed')
  for (const ws of FakeSocket.all.slice(0, MAX_SOCKETS_PER_OWNER)) {
    assert.deepEqual(ws.closed, { code: 1000, reason: 'window closed' })
    ws.emitClose(1000, 'window closed')
  }
  assert.equal(FakeSocket.all[MAX_SOCKETS_PER_OWNER].closed, null)
  assert.deepEqual(events, [])
  assert.equal((await relay.open(owner, req())).ok, true) // room again
})

test('a server close is reported exactly once; a renderer close sends no event', async () => {
  const { relay, events } = setup()
  const owner = {}
  const a = await relay.open(owner, req())
  const wsA = FakeSocket.all[0]
  wsA.emitOpen()
  wsA.emitClose(4404, 'no such stream')
  wsA.emitClose(1000, 'again')
  wsA.emitMessage('late')
  assert.deepEqual(events.slice(1), [{ owner, socketId: a.socketId, type: 'close', code: 4404, reason: 'no such stream' }])
  events.length = 0
  const b = await relay.open(owner, req())
  const wsB = FakeSocket.all[1]
  wsB.emitOpen()
  events.length = 0
  relay.close(owner, b.socketId)
  assert.deepEqual(wsB.closed, { code: 1000, reason: '' })
  wsB.emitClose(1000, '')
  wsB.emitMessage('late')
  assert.deepEqual(events, [])
})

test('a refused connect reports one 1006 close', async () => {
  const { relay, events } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitError()
  ws.emitClose(1006, '')
  assert.deepEqual(events, [{ owner, socketId, type: 'close', code: 1006, reason: 'connection failed' }])
})

test('closeForServer closes that entry\'s streams; the page hears each close at once, as 1012 (restart)', async () => {
  const { relay, events } = setup({ entries: { s1: 'ws://a:1', s2: 'ws://b:1' }, tokens: {} })
  const owner = {}
  await relay.open(owner, req())
  await relay.open(owner, req({ serverEntryId: 's2' }))
  relay.closeForServer('s1', 'server removed')
  assert.deepEqual(FakeSocket.all[0].closed, { code: 1000, reason: 'server removed' })
  assert.equal(FakeSocket.all[1].closed, null)
  assert.deepEqual(events.map((e) => [e.type, e.code, e.reason]), [['close', 1012, 'server removed']])
  // the socket's own close later is not a second one
  FakeSocket.all[0].emitClose(1000, 'server removed')
  assert.equal(events.length, 1)
})

test('only the first text the renderer sends (the hello) gets the token', async () => {
  const { relay } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  relay.send(owner, socketId, '{"type":"hello","token":""}')
  relay.send(owner, socketId, '{"type":"hello","token":""}')
  relay.send(owner, socketId, '{"type":"input","token":""}')
  assert.deepEqual(ws.sent.map((t) => JSON.parse(t).token), ['T', '', ''])
})

test('binary from the renderer is refused', async () => {
  const { relay } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  relay.send(owner, socketId, new Uint8Array([1, 2, 3]))
  relay.send(owner, socketId, new ArrayBuffer(4))
  assert.deepEqual(ws.sent, [])
})

test('a renderer that stops acking while frames are refused for 30 s gets its stream closed with 4101', async () => {
  FakeSocket.all = []
  const events = []
  let t = 0
  const relay = createStreamRelay({
    WebSocket: FakeSocket,
    entries: { get: () => ({ url: 'ws://h:1' }), removing: () => false, token: async () => 'T' },
    send: (owner, event) => events.push(event),
    alive: () => true,
    watch: () => {},
    now: () => t
  })
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  const delta = new Uint8Array(STREAM_HIGH_WATER + 1024)
  ws.emitMessage(delta.slice().buffer) // fills the budget past the mark
  ws.emitMessage(delta.slice().buffer) // refused at t=0
  t = 29_000
  ws.emitMessage(delta.slice().buffer)
  relay.ack(owner, socketId, 1) // an ack resets the clock
  t = 50_000
  ws.emitMessage(delta.slice().buffer)
  t = 79_999
  ws.emitMessage(delta.slice().buffer)
  assert.equal(ws.closed, null)
  t = 80_000
  ws.emitMessage(delta.slice().buffer)
  assert.deepEqual(ws.closed, { code: 1000, reason: 'renderer not reading' })
  ws.emitClose(1000, 'renderer not reading')
  assert.deepEqual(events.filter((e) => e.type === 'close'), [{ socketId, type: 'close', code: 4101, reason: 'renderer not reading' }])
})

test('a renderer text over the stream frame limit is dropped', async () => {
  const { relay } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  relay.send(owner, socketId, 'x'.repeat(64 * 1024 + 1))
  relay.send(owner, socketId, 'x'.repeat(64 * 1024))
  assert.equal(ws.sent.length, 1)
})

test('a renderer that has acked everything is not closed while deltas wait over 30 s for a keyframe', async () => {
  FakeSocket.all = []
  const events = []
  let t = 0
  const relay = createStreamRelay({
    WebSocket: FakeSocket,
    entries: { get: () => ({ url: 'ws://h:1' }), removing: () => false, token: async () => 'T' },
    send: (owner, event) => events.push(event),
    alive: () => true,
    watch: () => {},
    now: () => t
  })
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  const delta = new Uint8Array(64 * 1024)
  for (let i = 0; i <= STREAM_HIGH_WATER / delta.length; i++) ws.emitMessage(delta.slice().buffer) // over the mark
  ws.emitMessage(delta.slice().buffer) // refused: now waiting for a keyframe, clock running
  relay.ack(owner, socketId, STREAM_HIGH_WATER * 2) // caught up (acks only what was sent)
  for (t = 0; t <= 60_000; t += 1_000) ws.emitMessage(delta.slice().buffer) // deltas only, all refused
  assert.equal(ws.closed, null)
  assert.deepEqual(events.filter((e) => e.type === 'close'), [])
  ws.emitMessage(key(16).buffer)
  assert.equal(events.at(-1).type, 'binary')
})

test('an error event after open does not close the stream early', async () => {
  const { relay, events } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  ws.emitError()
  assert.equal(ws.closed, null)
  assert.deepEqual(events.map((e) => e.type), ['open'])
  ws.emitMessage('still here')
  ws.emitClose(1011, 'boom')
  assert.deepEqual(events.slice(1), [
    { owner, socketId, type: 'text', data: 'still here' },
    { owner, socketId, type: 'close', code: 1011, reason: 'boom' }
  ])
})

test('closeForServer then send delivers no hello', async () => {
  const { relay } = setup()
  const owner = {}
  const { socketId } = await relay.open(owner, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  relay.closeForServer('s1', 'server removed')
  relay.send(owner, socketId, '{"type":"hello","token":""}')
  assert.deepEqual(ws.sent, [])
})

test('a non-ArrayBuffer binary message is dropped with one warning per stream', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { relay, events } = setup()
  await relay.open({}, req())
  const ws = FakeSocket.all[0]
  ws.emitOpen()
  ws.emitMessage(new Uint8Array([0, 0, 0, 1])) // a view, not an ArrayBuffer
  ws.emitMessage({ size: 4 })
  assert.equal(warn.mock.callCount(), 1)
  assert.deepEqual(events.map((e) => e.type), ['open'])
})
