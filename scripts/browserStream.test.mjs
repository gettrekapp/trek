// scripts/browserStream.test.mjs — the web client's plugin streams (iOS Simulator S1b-1 Task 4) over a fake WebSocket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { browserStream } from '../src/web/browserStream.ts'

class FakeSocket {
  static made = []
  constructor(url) {
    this.url = url
    this.sent = []
    this.closed = []
    FakeSocket.made.push(this)
  }
  send(d) {
    this.sent.push(d)
  }
  close(code, reason) {
    this.closed.push([code, reason])
  }
}

function setup(href = 'http://127.0.0.1:7345/p/abc') {
  FakeSocket.made = []
  const api = browserStream(() => href, FakeSocket)
  const events = []
  api.onEvent((e) => events.push(e))
  return { api, events }
}
const req = (over = {}) => ({ serverEntryId: 'ignored', path: '/sim/stream', query: 'device=ABC&fps=30', ...over })

test('open: absolute path on the page origin, arraybuffer, wss for https', async () => {
  const { api } = setup()
  const r = await api.open(req())
  assert.equal(r.ok, true)
  assert.equal(FakeSocket.made[0].url, 'ws://127.0.0.1:7345/sim/stream?device=ABC&fps=30')
  assert.equal(FakeSocket.made[0].binaryType, 'arraybuffer')
  const s = setup('https://trek.example.com/p/x')
  await s.api.open(req({ query: '' }))
  assert.equal(FakeSocket.made[0].url, 'wss://trek.example.com/sim/stream')
})

test('open: ids come from a counter; bad path or query is refused with no socket', async () => {
  const { api } = setup()
  const a = await api.open(req())
  const b = await api.open(req())
  assert.notEqual(a.socketId, b.socketId)
  FakeSocket.made = []
  for (const bad of [{ path: '/sim' }, { path: '/Sim/stream' }, { path: 'sim/stream' }, { path: '/sim/a/b' }, { path: 5 }, { query: 5 }, { query: 'bad-key=1' }]) {
    const r = await api.open(req(bad))
    assert.equal(r.ok, false, JSON.stringify(bad))
    assert.equal(r.removed, false)
  }
  assert.equal(FakeSocket.made.length, 0)
})

test('refusal reasons', async () => {
  const { api } = setup()
  assert.equal((await api.open(req({ path: '/x' }))).reason, 'Bad stream path')
  assert.equal((await api.open(req({ query: 5 }))).reason, 'Bad stream query')
  assert.match((await api.open(req({ query: 'bad-key=1' }))).reason, /^Bad stream query: /)
})

test('a base-path page URL still gives the absolute stream path', async () => {
  const { api } = setup('https://h/p/abc')
  await api.open(req({ query: '' }))
  assert.equal(FakeSocket.made[0].url, 'wss://h/sim/stream')
})

test('cap: 16 open sockets per page, a closed one frees a slot', async () => {
  const { api } = setup()
  const ids = []
  for (let i = 0; i < 16; i++) ids.push((await api.open(req())).socketId)
  const r = await api.open(req())
  assert.deepEqual([r.ok, r.reason], [false, 'Too many sockets for this window'])
  assert.equal(FakeSocket.made.length, 16)
  api.close(ids[0])
  assert.equal((await api.open(req())).ok, true)
})

test('events after a server-initiated close are ignored', async () => {
  const { api, events } = setup()
  await api.open(req())
  const ws = FakeSocket.made[0]
  ws.onclose({ code: 1000, reason: '' })
  ws.onopen({})
  ws.onmessage({ data: 'late' })
  assert.deepEqual(events.map((e) => e.type), ['close'])
})

test('events: open, text, binary as Uint8Array, one close', async () => {
  const { api, events } = setup()
  const { socketId } = await api.open(req())
  const ws = FakeSocket.made[0]
  ws.onopen({})
  ws.onmessage({ data: 'hi' })
  ws.onmessage({ data: new Uint8Array([1, 2, 3]).buffer })
  ws.onerror({})
  ws.onclose({ code: 4100, reason: 'x' })
  ws.onclose({ code: 1006, reason: '' })
  assert.deepEqual(events.map((e) => e.type), ['open', 'text', 'binary', 'close'])
  assert.ok(events.every((e) => e.socketId === socketId))
  assert.equal(events[1].data, 'hi')
  assert.deepEqual([...events[2].data], [1, 2, 3])
  assert.ok(events[2].data instanceof Uint8Array)
  assert.deepEqual([events[3].code, events[3].reason], [4100, 'x'])
})

test('send passes text through unchanged; ack is a no-op; limits and unknown ids', async () => {
  const { api } = setup()
  const { socketId } = await api.open(req())
  const ws = FakeSocket.made[0]
  const hello = '{"type":"hello","token":""}'
  api.send(socketId, hello)
  assert.deepEqual(ws.sent, [hello])
  api.send(socketId, new Uint8Array(3))
  api.send(socketId, 'x'.repeat(64 * 1024 + 1))
  api.send(socketId, '€'.repeat(30000))
  api.send('nope', 'x')
  assert.equal(ws.sent.length, 1)
  api.send(socketId, 'x'.repeat(64 * 1024))
  assert.equal(ws.sent.length, 2)
  assert.equal(api.ack(socketId, 1024), undefined)
})

test('close: closes the socket and no events follow', async () => {
  const { api, events } = setup()
  const { socketId } = await api.open(req())
  const ws = FakeSocket.made[0]
  api.close(socketId)
  assert.deepEqual(ws.closed, [[1000, '']])
  ws.onmessage({ data: 'late' })
  ws.onclose({ code: 1000, reason: '' })
  assert.deepEqual(events, [])
  api.close(socketId)
  assert.equal(ws.closed.length, 1)
})

test('onEvent: unsubscribe works; a throwing listener does not skip the others', async () => {
  const { api } = setup()
  const got = []
  api.onEvent(() => {
    throw new Error('boom')
  })
  const off = api.onEvent((e) => got.push(e.type))
  await api.open(req())
  FakeSocket.made[0].onopen({})
  off()
  FakeSocket.made[0].onmessage({ data: 'x' })
  assert.deepEqual(got, ['open'])
})

test('open: a throwing socket constructor is a refusal', async () => {
  const api = browserStream(() => 'http://h/', class { constructor() { throw new Error('nope') } })
  const r = await api.open(req())
  assert.equal(r.ok, false)
})
