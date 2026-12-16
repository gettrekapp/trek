// scripts/portForward.test.mjs — the desktop port forwarder core (src/main/portForward.ts) with a fake WebSocket and
// real node:net listeners on free loopback ports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createPortForwarder, forwardKey, MAX_PENDING_TO_BROWSER } from '../src/main/portForward.ts'
import { TUNNEL_HIGH_WATER, TUNNEL_MAX_FRAME } from '../src/shared/tunnel.ts'

/** Dispatches the events the forwarder listens for (addEventListener: open, message, error, close). */
class FakeSocket {
  static all = []
  constructor(url) {
    this.url = url
    this.binaryType = 'blob'
    this.bufferedAmount = 0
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
    // Copy: a subarray of a TCP chunk would otherwise alias the forwarder's buffer
    this.sent.push(typeof data === 'string' ? data : Uint8Array.from(data))
  }
  close(code, reason) {
    this.closed = { code, reason }
    this.readyState = 2
  }
  open() {
    this.readyState = 1
    this.dispatch('open', {})
  }
  serverSend(data) {
    this.dispatch('message', { data })
  }
  serverError() {
    this.dispatch('error', {})
  }
  serverClose(code) {
    this.readyState = 3
    this.dispatch('close', { code, reason: '' })
  }
  /** Binary frames sent after the hello, as one buffer */
  bytes() {
    return Buffer.concat(this.sent.slice(1).map((b) => Buffer.from(b)))
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const ab = (s) => new TextEncoder().encode(s).buffer

function setup(events = [], over = {}) {
  FakeSocket.all = []
  const fwd = createPortForwarder({
    WebSocket: FakeSocket,
    entries: { get: (id) => (id === 'remote' ? { url: 'https://srv.example:7345' } : undefined), token: async () => 'tok' },
    send: (owner, event) => events.push({ owner, event }),
    bindHosts: ['127.0.0.1'],
    ...over
  })
  return { fwd, events }
}
const reqFor = (port, worktreeId = 'w') => ({ serverEntryId: 'remote', projectId: 'p', worktreeId, ports: [port] })

/** Forwards a free port, connects a client and opens its tunnel socket through ready */
async function connected(fwd, { ready = true } = {}) {
  const port = await freePort()
  const req = reqFor(port)
  await fwd.forward('w1', req)
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  await tick()
  const ws = FakeSocket.all.at(-1)
  ws.open()
  await tick(5)
  if (ready) ws.serverSend('{"type":"ready"}')
  return { port, req, c, ws }
}

test('forward listens on the port; a connection opens one tunnel socket with the token in its hello', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port] })
  assert.deepEqual(res.ports, [{ port, state: 'forwarding' }])
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  await tick()
  assert.equal(FakeSocket.all.length, 1)
  const ws = FakeSocket.all[0]
  assert.equal(ws.url, `wss://srv.example:7345/_tunnel?projectId=p&worktreeId=w&port=${port}`)
  assert.equal(ws.binaryType, 'arraybuffer')
  ws.open()
  await tick(5)
  assert.deepEqual(JSON.parse(ws.sent[0]), { type: 'hello', protocolVersion: 2, token: 'tok' })
  ws.serverSend('{"type":"ready"}')
  c.write('GET / HTTP/1.1\r\n\r\n')
  await tick()
  assert.equal(Buffer.from(ws.sent[1]).toString(), 'GET / HTTP/1.1\r\n\r\n')
  ws.serverSend(ab('HTTP/1.1 200 OK\r\n\r\nhi'))
  const [data] = await once(c, 'data')
  assert.match(data.toString(), /hi$/)
  c.destroy()
  fwd.ownerGone('w1')
})

test('bytes written before ready go out only after it, in order', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd, { ready: false })
  c.write('one,')
  await tick()
  c.write('two,')
  await tick()
  assert.equal(ws.sent.length, 1, 'only the hello before ready')
  ws.serverSend('{"type":"ready"}')
  await tick()
  c.write('three')
  await tick()
  assert.equal(ws.bytes().toString(), 'one,two,three')
  c.destroy()
  fwd.ownerGone('w1')
})

test('large TCP writes go out in frames no bigger than TUNNEL_MAX_FRAME', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  const big = Buffer.alloc(TUNNEL_MAX_FRAME * 3 + 17)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  c.write(big)
  for (let i = 0; i < 100 && ws.bytes().length < big.length; i++) await tick()
  assert.ok(ws.sent.slice(1).every((f) => f.length <= TUNNEL_MAX_FRAME))
  assert.ok(ws.bytes().equals(big))
  c.destroy()
  fwd.ownerGone('w1')
})

test('a busy port is reported, the others still forward', async () => {
  const { fwd } = setup()
  const busy = createServer().listen(0, '127.0.0.1')
  await once(busy, 'listening')
  const free = await freePort()
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [busy.address().port, free] })
  assert.equal(res.ports[0].state, 'busy')
  assert.equal(res.ports[1].state, 'forwarding')
  fwd.ownerGone('w1')
  busy.close()
})

test('a second bind host in use makes the whole port busy and frees the first', async () => {
  // The same host twice: the second listen fails with EADDRINUSE, as ::1 would when something holds it
  const { fwd } = setup([], { bindHosts: ['127.0.0.1', '127.0.0.1'] })
  const port = await freePort()
  const res = await fwd.forward('w1', reqFor(port))
  assert.equal(res.ports[0].state, 'busy')
  await tick()
  const s = createServer().listen(port, '127.0.0.1')
  await once(s, 'listening')
  s.close()
  // Not left in the table: a later forward tries again
  const other = setup().fwd
  const again = await other.forward('w1', reqFor(port))
  assert.equal(again.ports[0].state, 'forwarding')
  other.ownerGone('w1')
})

test('an IPv6 address this machine lacks is skipped: IPv4 alone forwards', async () => {
  const { fwd } = setup([], { bindHosts: ['127.0.0.1', '2001:db8::1'] })
  const port = await freePort()
  const res = await fwd.forward('w1', reqFor(port))
  assert.deepEqual(res.ports, [{ port, state: 'forwarding' }])
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  c.destroy()
  fwd.ownerGone('w1')
})

test('two windows share a listener; the last stop closes it', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const req = { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port] }
  await fwd.forward('w1', req)
  await fwd.forward('w2', req)
  fwd.stop('w1', forwardKey(req))
  const c1 = connect(port, '127.0.0.1')
  await once(c1, 'connect')
  c1.destroy()
  fwd.stop('w2', forwardKey(req))
  await tick()
  const c2 = connect(port, '127.0.0.1')
  const [err] = await once(c2, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('two forwards of one port at once bind it once and both forward', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const req = reqFor(port)
  const [a, b] = await Promise.all([fwd.forward('w1', req), fwd.forward('w2', req)])
  assert.equal(a.ports[0].state, 'forwarding')
  assert.equal(b.ports[0].state, 'forwarding')
  fwd.ownerGone('w1')
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  c.destroy()
  fwd.ownerGone('w2')
  await tick()
  const c2 = connect(port, '127.0.0.1')
  const [err] = await once(c2, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('a forward that joins a bind which then fails hears the failure, not forwarding', async () => {
  const { fwd } = setup()
  const busy = createServer().listen(0, '127.0.0.1')
  await once(busy, 'listening')
  const req = reqFor(busy.address().port)
  const [a, b] = await Promise.all([fwd.forward('w1', req), fwd.forward('w2', req)])
  assert.equal(a.ports[0].state, 'busy')
  assert.equal(b.ports[0].state, 'busy')
  busy.close()
})

test('the same port for another worktree is busy in Trek', async () => {
  const { fwd } = setup()
  const port = await freePort()
  await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'a', ports: [port] })
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'b', ports: [port] })
  assert.equal(res.ports[0].state, 'busy')
  fwd.ownerGone('w1')
})

test('a 4404 close marks the port refused and stops it; the window hears it', async () => {
  const { fwd, events } = setup()
  const port = await freePort()
  const req = { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port] }
  await fwd.forward('w1', req)
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  await tick()
  FakeSocket.all[0].open()
  FakeSocket.all[0].serverClose(4404)
  await once(c, 'close')
  const last = events.at(-1)
  assert.equal(last.owner, 'w1')
  assert.deepEqual(last.event, { key: forwardKey(req), ports: [{ port, state: 'refused', message: 'not running on the server' }] })
  await tick()
  const c2 = connect(port, '127.0.0.1')
  const [err] = await once(c2, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
  fwd.ownerGone('w1')
})

test('a 4502 close ends that connection only; the port keeps forwarding, nobody is told', async () => {
  const { fwd, events } = setup()
  const { port, c, ws } = await connected(fwd, { ready: false })
  ws.serverClose(4502)
  await once(c, 'close')
  assert.equal(events.length, 0)
  const c2 = connect(port, '127.0.0.1')
  await once(c2, 'connect')
  await tick()
  assert.equal(FakeSocket.all.length, 2)
  c2.destroy()
  fwd.ownerGone('w1')
})

test('a socket error before ready ends the TCP connection', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd, { ready: false })
  ws.serverError()
  await once(c, 'close')
  fwd.ownerGone('w1')
})

test('the browser closing closes the tunnel socket; a closing socket pipes nothing more', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  c.destroy()
  await tick()
  assert.equal(ws.closed?.code, 1000)
  // Frames still arriving on the closing socket are not written anywhere (and do not throw)
  ws.serverSend(ab('late'))
  ws.serverClose(1000)
  fwd.ownerGone('w1')
})

test('frames from a socket that is closing are not written to TCP', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  let got = ''
  c.on('data', (d) => (got += d))
  ws.readyState = 2
  ws.serverSend(ab('dropped'))
  await tick()
  assert.equal(got, '')
  c.destroy()
  fwd.ownerGone('w1')
})

test('TCP pauses while the socket is over the high-water mark and resumes once it drains', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  ws.bufferedAmount = TUNNEL_HIGH_WATER + 1
  c.write('a')
  await tick()
  c.write('b')
  await tick(40)
  assert.equal(ws.bytes().toString(), 'a', 'paused after the first chunk')
  ws.bufferedAmount = 0
  await tick(40)
  assert.equal(ws.bytes().toString(), 'ab')
  c.destroy()
  fwd.ownerGone('w1')
})

test('a connection closed while waiting for drain clears its timer (the test process exits)', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  ws.bufferedAmount = TUNNEL_HIGH_WATER + 1
  c.write('a')
  await tick()
  c.destroy()
  await tick()
  assert.equal(ws.closed?.code, 1000)
  fwd.ownerGone('w1')
})

test('a browser that stops reading is cut once too much waits for it', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  c.pause()
  ws.serverSend(new Uint8Array(MAX_PENDING_TO_BROWSER + TUNNEL_MAX_FRAME).buffer)
  await tick()
  assert.equal(ws.closed?.code, 1000)
  c.destroy()
  fwd.ownerGone('w1')
})

test('ownerGone closes the listener and its open connections', async () => {
  const { fwd } = setup()
  const { port, c, ws } = await connected(fwd)
  fwd.ownerGone('w1')
  await once(c, 'close')
  assert.equal(ws.closed?.code, 1000)
  await tick()
  const c2 = connect(port, '127.0.0.1')
  const [err] = await once(c2, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('closeForServer closes that server entry’s listeners', async () => {
  const { fwd } = setup()
  const port = await freePort()
  await fwd.forward('w1', reqFor(port))
  fwd.closeForServer('remote')
  await tick()
  const c = connect(port, '127.0.0.1')
  const [err] = await once(c, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('stop while still binding leaves nothing listening', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const req = reqFor(port)
  const pending = fwd.forward('w1', req)
  fwd.stop('w1', forwardKey(req))
  await pending
  await tick()
  const c = connect(port, '127.0.0.1')
  const [err] = await once(c, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('the local server and unknown entries are refused', async () => {
  const { fwd } = setup()
  await assert.rejects(fwd.forward('w1', { serverEntryId: 'gone', projectId: 'p', worktreeId: 'w', ports: [1234] }), /no longer listed/)
  await assert.rejects(fwd.forward('w1', { serverEntryId: 'local', projectId: 'p', worktreeId: 'w', ports: [1234] }), /local server/)
})

test('bad ports are dropped', async () => {
  const { fwd } = setup()
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [0, -1, 70000, 1.5] })
  assert.deepEqual(res.ports, [])
})
