// scripts/serverTunnel.test.mjs — trek-server's `/_tunnel` route (remote stack port forwarding) on a real server on
// loopback: after the hello's token check, a port the worktree publishes is piped byte for byte to 127.0.0.1 (HTTP
// with its Host intact, a WebSocket upgrade, a 4 MiB body); any other port, the server's own ports, a bad query, a
// bad token, an Origin header and the phone listener are refused; a revoked token closes a piped tunnel.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { freePort, hello, startTunnelServer, until } from './tunnelTestServer.mjs'
import { TUNNEL_HIGH_WATER } from '../src/shared/tunnel.ts'

const READY = '{"type":"ready"}'

/** Waits for the tunnel's `ready` (its first message) */
const ready = (s) => until(() => s.messages[0] === READY, 'ready')

/** The tunnel's close code, failing (rather than hanging) if it stays open for 5 s */
const closeCode = async (s) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('the tunnel stayed open')), 5000)
  })
  try {
    return (await Promise.race([s.closed, timeout]))[0]
  } finally {
    clearTimeout(timer)
  }
}

test('a tunnel to an allowed port carries HTTP with its Host intact', async (t) => {
  const { tunnel, targetPort } = await startTunnelServer(t)
  const s = await tunnel()
  await ready(s)
  s.ws.send(Buffer.from(`GET / HTTP/1.1\r\nHost: app.localhost:${targetPort}\r\nConnection: close\r\n\r\n`))
  await until(() => s.bytes().toString().includes(`host=app.localhost:${targetPort}`), 'the echoed host')
  assert.match(s.bytes().toString(), /^HTTP\/1\.1 200 /)
  // The target closes its end (Connection: close): the tunnel closes with it.
  const [code] = await s.closed
  assert.equal(code, 1000)
})

test('a port the worktree does not publish is refused with 4404', async (t) => {
  const { tunnel } = await startTunnelServer(t)
  const s = await tunnel(await freePort())
  const [code] = await s.closed
  assert.equal(code, 4404)
  assert.deepEqual(s.messages, [])
})

test('the server\'s own port is refused with 4404 even when the allow-list has it', async (t) => {
  const { tunnel, port, published } = await startTunnelServer(t)
  published.push(port)
  const s = await tunnel(port)
  assert.equal(await closeCode(s), 4404)
  assert.deepEqual(s.messages, [])
})

test('a bad token closes unauthorized (4003); a bad query or a bad hello closes 4400', async (t) => {
  const { tunnel, open, projectId, targetPort, tunnelPath } = await startTunnelServer(t)
  const bad = await tunnel(targetPort, 'nope')
  const [code] = await bad.closed
  assert.equal(code, 4003)
  assert.deepEqual(bad.messages, [])
  const q = open(`/_tunnel?projectId=${projectId}&port=0`)
  await q.opened
  q.ws.send(hello('x'))
  assert.equal((await q.closed)[0], 4400)
  // Binary before the hello, or not JSON
  for (const first of [Buffer.from('hi'), 'not json', JSON.stringify({ type: 'nope' })]) {
    const h = open(tunnelPath(targetPort))
    await h.opened
    h.ws.send(first)
    assert.equal((await h.closed)[0], 4400)
    assert.deepEqual(h.messages, [])
  }
})

test('a worktree id that is not the project\'s is refused 4404', async (t) => {
  const { open, tunnelPath, targetPort, token } = await startTunnelServer(t)
  const s = open(tunnelPath(targetPort, 'nope'))
  await s.opened
  s.ws.send(hello(token))
  assert.equal((await s.closed)[0], 4404)
})

test('nothing listening on an allowed port closes 4502', async (t) => {
  const { tunnel, closeTarget } = await startTunnelServer(t)
  await closeTarget()
  const s = await tunnel()
  assert.equal((await s.closed)[0], 4502)
  assert.deepEqual(s.messages, [])
})

test('an upgrade carrying an Origin header is refused 403', async (t) => {
  const { open, tunnelPath, targetPort, port } = await startTunnelServer(t)
  for (const origin of [`http://127.0.0.1:${port}`, 'null', 'https://evil.example']) {
    const s = open(tunnelPath(targetPort), { origin })
    assert.equal(await s.refused, 403, origin)
  }
})

test('a WebSocket upgrade to the target passes through the tunnel; a 4 MiB body arrives whole', async (t) => {
  const { tunnel, targetPort } = await startTunnelServer(t)
  const up = await tunnel()
  await ready(up)
  up.ws.send(
    Buffer.from(
      `GET /ws HTTP/1.1\r\nHost: app.localhost:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    )
  )
  await until(() => up.bytes().includes('\r\n\r\n'), 'the upgrade answer')
  assert.match(up.bytes().toString('latin1'), /^HTTP\/1\.1 101 /)
  const headerEnd = up.bytes().indexOf('\r\n\r\n') + 4
  // A masked (all-zero mask) text frame "hi"; the target echoes it unmasked
  up.ws.send(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69]))
  await until(() => up.bytes().length >= headerEnd + 4, 'the echoed frame')
  assert.deepEqual([...up.bytes().subarray(headerEnd, headerEnd + 4)], [0x81, 0x02, 0x68, 0x69])
  up.ws.close()

  const post = await tunnel()
  await ready(post)
  post.ws.send(Buffer.from('POST /count HTTP/1.1\r\nHost: x\r\nContent-Length: 4194304\r\nConnection: close\r\n\r\n'))
  for (let i = 0; i < 16; i++) post.ws.send(Buffer.alloc(262144, 97))
  await until(() => /\r\n\r\n\d+$/.test(post.bytes().toString()) || post.ws.readyState === post.ws.CLOSED, 'the count', 15_000)
  const text = post.bytes().toString()
  assert.equal(text.slice(text.indexOf('\r\n\r\n') + 4), '4194304')
})

test('revoking the token closes a piped tunnel', async (t) => {
  const { tunnel, revoke } = await startTunnelServer(t)
  const s = await tunnel()
  await ready(s)
  revoke()
  const [code] = await s.closed
  assert.equal(code, 4003)
})

test('the phone listener refuses tunnels (403), and its port is refused as a target (4404)', async (t) => {
  const { localToken, open, mainSocket, tunnel, tunnelPath, targetPort, published } = await startTunnelServer(t, { local: true })
  const phonePort = await freePort()
  const app = await mainSocket(localToken)
  const on = await app.request('phoneAccess.set', { enabled: true, port: phonePort })
  assert.equal(on.ok, true, JSON.stringify(on))
  const viaPhone = open(tunnelPath(targetPort), {}, phonePort)
  assert.equal(await viaPhone.refused, 403)
  published.push(phonePort)
  const toPhone = await tunnel(phonePort)
  assert.equal(await closeCode(toPhone), 4404)
  await app.request('phoneAccess.set', { enabled: false })
})

test('a request sent with the hello, before ready, is held and delivered', async (t) => {
  const { open, tunnelPath, token, targetPort } = await startTunnelServer(t)
  const s = open(tunnelPath(targetPort))
  await s.opened
  // Same tick: the server reads both in one go and must hold the request until TCP is up
  s.ws.send(hello(token))
  s.ws.send(Buffer.from(`GET / HTTP/1.1\r\nHost: early.localhost:${targetPort}\r\nConnection: close\r\n\r\n`))
  await until(() => s.bytes().toString().includes(`host=early.localhost:${targetPort}`), 'the echoed host')
  assert.equal(s.messages[0], READY)
})

test('more than the high water sent before TCP is up never arrives cut: piped whole, or closed 1009', async (t) => {
  // TCP connects 300 ms late
  const tunnelConnect = (port) => {
    const tcp = new Socket()
    setTimeout(() => tcp.connect(port, '127.0.0.1'), 300)
    return tcp
  }
  const { open, tunnelPath, token, targetPort } = await startTunnelServer(t, { tunnelConnect })
  const s = open(tunnelPath(targetPort))
  await s.opened
  const size = TUNNEL_HIGH_WATER + 4 * 262144
  s.ws.send(hello(token))
  s.ws.send(Buffer.from(`POST /count HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`))
  for (let sent = 0; sent < size; sent += 262144) s.ws.send(Buffer.alloc(262144, 97))
  const [code] = await s.closed
  const text = s.bytes().toString()
  if (code === 1009) assert.equal(text, '', 'nothing piped before the 1009')
  else assert.equal(text.slice(text.indexOf('\r\n\r\n') + 4), String(size))
})

test('a target that stops reading for a while still gets every byte, and the heartbeat does not cut the paused tunnel', async (t) => {
  // Pings every 50 ms: without the pause rule, three unanswered ones (pongs unread while paused) would terminate it
  const { tunnel } = await startTunnelServer(t, { heartbeatMs: 50, slowMs: 1000 })
  const s = await tunnel()
  await ready(s)
  const size = 16 * 1024 * 1024
  s.ws.send(Buffer.from(`POST /slow-count HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`))
  for (let sent = 0; sent < size; sent += 262144) s.ws.send(Buffer.alloc(262144, 97))
  const [code] = await s.closed
  const text = s.bytes().toString()
  assert.equal(text.slice(text.indexOf('\r\n\r\n') + 4), String(size))
  assert.equal(code, 1000)
})

test('a burst of tunnels to one worktree shares one allow-list lookup', async (t) => {
  const { tunnel, lookups } = await startTunnelServer(t)
  const before = lookups()
  const all = await Promise.all(Array.from({ length: 6 }, () => tunnel()))
  for (const s of all) await ready(s)
  assert.equal(lookups() - before, 1)
})

test('a failed allow-list read (docker ps) closes 4502, transient, not 4404; tunnel.ports answers TOOL_ERROR', async (t) => {
  const { tunnel, docker, mainSocket, projectId, worktreeId } = await startTunnelServer(t)
  docker.fails = new Error('Cannot connect to the Docker daemon')
  const s = await tunnel()
  assert.equal(await closeCode(s), 4502)
  assert.deepEqual(s.messages, [])
  const main = await mainSocket()
  const res = await main.request('tunnel.ports', { projectId, worktreeId })
  assert.equal(res.ok, false, JSON.stringify(res))
  assert.equal(res.error.code, 'TOOL_ERROR')
  assert.match(res.error.message, /Docker daemon/)
  const unknown = await main.request('tunnel.ports', { projectId, worktreeId: 'nope' })
  assert.notEqual(unknown.error?.code, 'TOOL_ERROR', JSON.stringify(unknown))
})
