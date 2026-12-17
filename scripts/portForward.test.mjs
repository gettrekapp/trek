// scripts/portForward.test.mjs — the desktop port forwarder core (src/main/portForward.ts) with a fake WebSocket and
// real node:net listeners on free loopback ports; and the IPC request check (src/main/portForwardRules.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createPortForwarder, forwardKey, MAX_PENDING_TO_BROWSER } from '../src/main/portForward.ts'
import { parsePortForwardRequest } from '../src/main/portForwardRules.ts'
import { TUNNEL_HIGH_WATER, TUNNEL_MAX_FRAME } from '../src/shared/tunnel.ts'
import { posixOnly } from './testPlatform.mjs'

// Windows loopback takes the whole body into its own buffers while the client is paused, so nothing waits in the
// forwarder and these can't be set up there; the forwarder's logic is the same on every platform.
const queuesInForwarder = posixOnly("a paused loopback client leaves bytes waiting in the forwarder (Windows' loopback buffers take them all)")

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
/** Only where a test checks that something did NOT happen (or lets a slow reader fall behind) */
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
/** Polls `fn` every 5 ms until it is truthy, for up to `ms` */
async function until(fn, what = 'the condition', ms = 5000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error(`no ${what} within ${ms} ms`)
    await tick(5)
  }
}
const ab = (s) => new TextEncoder().encode(s).buffer

/** The port takes no connections (its listener closed), retrying briefly while a close settles */
async function untilRefuses(port) {
  const end = Date.now() + 5000
  for (;;) {
    const c = connect(port, '127.0.0.1')
    const result = await new Promise((resolve) => {
      c.once('connect', () => resolve('open'))
      c.once('error', (e) => resolve(e.code))
    })
    c.destroy()
    if (result === 'ECONNREFUSED') return
    if (Date.now() > end) assert.fail(`port ${port} still accepts connections`)
    await tick(5)
  }
}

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

/** Forwards a free port, connects a client and opens its tunnel socket (through ready unless told not to) */
async function connected(fwd, { ready = true } = {}) {
  const port = await freePort()
  const req = reqFor(port)
  await fwd.forward('w1', req)
  const before = FakeSocket.all.length
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  await until(() => FakeSocket.all.length > before, 'a tunnel socket')
  const ws = FakeSocket.all.at(-1)
  ws.open()
  await until(() => ws.sent.length === 1, 'the hello')
  if (ready) ws.serverSend('{"type":"ready"}')
  return { port, req, c, ws }
}

/** Everything the client receives until it closes */
const readAll = (c) =>
  new Promise((resolve) => {
    const chunks = []
    c.on('data', (d) => chunks.push(d))
    c.on('close', () => resolve(Buffer.concat(chunks)))
  })

test('forward listens on the port; a connection opens one tunnel socket with the token in its hello', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port] })
  assert.deepEqual(res.ports, [{ port, state: 'forwarding' }])
  const c = connect(port, '127.0.0.1')
  await once(c, 'connect')
  await until(() => FakeSocket.all.length === 1, 'a tunnel socket')
  const ws = FakeSocket.all[0]
  assert.equal(ws.url, `wss://srv.example:7345/_tunnel?projectId=p&worktreeId=w&port=${port}`)
  assert.equal(ws.binaryType, 'arraybuffer')
  ws.open()
  await until(() => ws.sent.length === 1, 'the hello')
  assert.deepEqual(JSON.parse(ws.sent[0]), { type: 'hello', protocolVersion: 2, token: 'tok' })
  ws.serverSend('{"type":"ready"}')
  c.write('GET / HTTP/1.1\r\n\r\n')
  await until(() => ws.sent.length === 2, 'the request')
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
  await until(() => ws.bytes().toString() === 'one,two,', 'the early bytes')
  c.write('three')
  await until(() => ws.bytes().toString() === 'one,two,three', 'all the bytes')
  c.destroy()
  fwd.ownerGone('w1')
})

test('large TCP writes go out in frames no bigger than TUNNEL_MAX_FRAME', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  const big = Buffer.alloc(TUNNEL_MAX_FRAME * 3 + 17)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  c.write(big)
  await until(() => ws.bytes().length >= big.length, 'all the bytes')
  assert.ok(ws.sent.slice(1).every((f) => f.length <= TUNNEL_MAX_FRAME))
  assert.ok(ws.bytes().equals(big))
  c.destroy()
  fwd.ownerGone('w1')
})

test('a large body the server sends and then closes normally reaches a slow browser whole', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  c.pause()
  const big = new Uint8Array(4 * 1024 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = i % 253
  for (let i = 0; i < big.length; i += 65536) ws.serverSend(big.slice(i, i + 65536).buffer)
  ws.serverClose(1000)
  // The browser falls behind: most of the body still waits in the forwarder's TCP buffer when the socket closes
  await tick(50)
  const all = readAll(c)
  c.resume()
  const got = await all
  assert.equal(got.length, big.length)
  assert.ok(got.equals(Buffer.from(big)))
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
  // Not left in the table, and the port is free again: a later forward binds it
  const other = setup().fwd
  let again
  for (let i = 0; i < 100; i++) {
    again = await other.forward('w1', reqFor(port))
    if (again.ports[0].state === 'forwarding') break
    await tick(5)
  }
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
  await untilRefuses(port)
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
  await untilRefuses(port)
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

test('a window reloaded during a several-port forward binds none of the later ports for it', async () => {
  const { fwd } = setup()
  const ports = [await freePort(), await freePort(), await freePort()]
  const pending = fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports })
  // The first port is binding now; the window's page goes
  fwd.ownerGone('w1')
  const res = await pending
  assert.deepEqual(
    res.ports.map((p) => [p.state, p.message]),
    ports.map(() => ['error', 'stopped'])
  )
  for (const port of ports) await untilRefuses(port)
  // The window's next page forwards as usual
  const again = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports })
  assert.ok(again.ports.every((p) => p.state === 'forwarding'))
  fwd.ownerGone('w1')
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
  await until(() => FakeSocket.all.length === 1, 'a tunnel socket')
  FakeSocket.all[0].open()
  FakeSocket.all[0].serverClose(4404)
  await once(c, 'close')
  const last = events.at(-1)
  assert.equal(last.owner, 'w1')
  assert.deepEqual(last.event, { key: forwardKey(req), ports: [{ port, state: 'refused', message: 'not running on the server' }] })
  await untilRefuses(port)
  fwd.ownerGone('w1')
})

test('a 4003 close tells the window the token was refused; the port keeps listening', async () => {
  const { fwd, events } = setup()
  const { port, req, c, ws } = await connected(fwd, { ready: false })
  ws.serverClose(4003)
  await once(c, 'close')
  assert.deepEqual(events, [{ owner: 'w1', event: { key: forwardKey(req), ports: [{ port, state: 'error', message: 'the server refused the token' }] } }])
  const c2 = connect(port, '127.0.0.1')
  await once(c2, 'connect')
  c2.destroy()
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
  await until(() => FakeSocket.all.length === 2, 'a second tunnel socket')
  c2.destroy()
  fwd.ownerGone('w1')
})

test('a connection whose server never says ready is ended after the ready timeout', async () => {
  const { fwd } = setup([], { readyTimeoutMs: 50 })
  const { c, ws } = await connected(fwd, { ready: false })
  await once(c, 'close')
  assert.equal(ws.closed?.code, 1000)
  fwd.ownerGone('w1')
})

test('ready in time clears the ready timeout', async () => {
  const { fwd } = setup([], { readyTimeoutMs: 50 })
  const { c, ws } = await connected(fwd)
  await tick(100)
  assert.equal(ws.closed, null)
  c.write('still here')
  await until(() => ws.bytes().toString() === 'still here', 'the bytes')
  c.destroy()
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
  await until(() => ws.closed?.code === 1000, 'the socket closed')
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
  await until(() => ws.bytes().toString() === 'a', 'the first chunk')
  c.write('b')
  await tick(40)
  assert.equal(ws.bytes().toString(), 'a', 'paused after the first chunk')
  ws.bufferedAmount = 0
  await until(() => ws.bytes().toString() === 'ab', 'the second chunk')
  c.destroy()
  fwd.ownerGone('w1')
})

test('a connection closed while waiting for drain clears its timer (the test process exits)', async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  ws.bufferedAmount = TUNNEL_HIGH_WATER + 1
  c.write('a')
  await until(() => ws.bytes().length === 1, 'the first chunk')
  c.destroy()
  await until(() => ws.closed?.code === 1000, 'the socket closed')
  fwd.ownerGone('w1')
})

test('a browser that stops reading is cut once too much waits for it', { skip: queuesInForwarder }, async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  c.pause()
  ws.serverSend(new Uint8Array(MAX_PENDING_TO_BROWSER + TUNNEL_MAX_FRAME).buffer)
  await until(() => ws.closed?.code === 1000, 'the socket closed')
  c.destroy()
  fwd.ownerGone('w1')
})

test('ownerGone closes the listener and its open connections', async () => {
  const { fwd } = setup()
  const { port, c, ws } = await connected(fwd)
  fwd.ownerGone('w1')
  await once(c, 'close')
  assert.equal(ws.closed?.code, 1000)
  await untilRefuses(port)
})

test('ownerGone cuts a connection still flushing after a normal close', { skip: queuesInForwarder }, async () => {
  const { fwd } = setup()
  const { c, ws } = await connected(fwd)
  c.pause()
  // Under MAX_PENDING_TO_BROWSER, and more than loopback's socket buffers hold
  const size = MAX_PENDING_TO_BROWSER - 512 * 1024
  ws.serverSend(new Uint8Array(size).buffer)
  ws.serverClose(1000)
  fwd.ownerGone('w1')
  // Cut, not flushed: the client hears the close without the whole body
  c.on('error', () => {})
  const all = readAll(c)
  c.resume()
  const got = await all
  assert.ok(got.length < size)
})

test('closeForServer closes that server entry’s listeners', async () => {
  const { fwd } = setup()
  const port = await freePort()
  await fwd.forward('w1', reqFor(port))
  fwd.closeForServer('remote')
  await untilRefuses(port)
})

test('stop while still binding leaves nothing listening', async () => {
  const { fwd } = setup()
  const port = await freePort()
  const req = reqFor(port)
  const pending = fwd.forward('w1', req)
  fwd.stop('w1', forwardKey(req))
  await pending
  await untilRefuses(port)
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

test('parsePortForwardRequest keeps a good request and drops extra fields', () => {
  assert.deepEqual(parsePortForwardRequest({ serverEntryId: 's', projectId: 'p', worktreeId: 'w', ports: [3000, 3001], extra: 1 }), {
    serverEntryId: 's',
    projectId: 'p',
    worktreeId: 'w',
    ports: [3000, 3001]
  })
  assert.deepEqual(parsePortForwardRequest({ serverEntryId: 's', projectId: 'p', worktreeId: 'w', ports: [] }).ports, [])
})

test('parsePortForwardRequest refuses bad ids, ports and shapes', () => {
  const good = { serverEntryId: 's', projectId: 'p', worktreeId: 'w', ports: [3000] }
  const bad = [
    null,
    'x',
    [],
    { ...good, serverEntryId: '' },
    { ...good, projectId: 1 },
    { ...good, worktreeId: 'w'.repeat(257) },
    { ...good, ports: 'x' },
    { ...good, ports: [0] },
    { ...good, ports: [65536] },
    { ...good, ports: [1.5] },
    { ...good, ports: ['3000'] },
    { ...good, ports: Array.from({ length: 65 }, (_, i) => 3000 + i) }
  ]
  for (const req of bad) assert.throws(() => parsePortForwardRequest(req), /bad port forward request/, String(JSON.stringify(req)).slice(0, 80))
})

test("a scope is its own forward: stopping one panel leaves the other panel's ports alone", async () => {
  const { fwd } = setup()
  const [a, b] = [await freePort(), await freePort()]
  const stack = { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [a], scope: 'stack' }
  const docker = { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [b], scope: 'docker' }
  assert.equal(forwardKey(stack), 'remote:p:w:stack')
  assert.equal(forwardKey({ ...stack, scope: undefined }), 'remote:p:w')
  assert.equal((await fwd.forward('w1', stack)).key, 'remote:p:w:stack')
  assert.equal((await fwd.forward('w1', docker)).ports[0].state, 'forwarding')
  fwd.stop('w1', forwardKey(stack))
  await untilRefuses(a)
  const c = connect(b, '127.0.0.1')
  await once(c, 'connect')
  c.destroy()
  fwd.ownerGone('w1')
  await untilRefuses(b)
})

test("a port another scope forwards is busy, and says so", async () => {
  const { fwd } = setup()
  const port = await freePort()
  await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port], scope: 'stack' })
  const res = await fwd.forward('w1', { serverEntryId: 'remote', projectId: 'p', worktreeId: 'w', ports: [port], scope: 'docker' })
  assert.deepEqual(res.ports, [{ port, state: 'busy', message: `port ${port} is forwarded by another panel or worktree` }])
  fwd.ownerGone('w1')
  await untilRefuses(port)
})

test('parsePortForwardRequest keeps a good scope and refuses a bad one', () => {
  const good = { serverEntryId: 's', projectId: 'p', worktreeId: 'w', ports: [3000] }
  assert.equal(parsePortForwardRequest({ ...good, scope: 'docker' }).scope, 'docker')
  assert.equal('scope' in parsePortForwardRequest(good), false)
  for (const scope of ['', 'Stack', 'a:b', 'x'.repeat(17), 1, null]) {
    assert.throws(() => parsePortForwardRequest({ ...good, scope }), /bad port forward request/, String(scope))
  }
})
