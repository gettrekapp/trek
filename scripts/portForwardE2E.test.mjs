// scripts/portForwardE2E.test.mjs — remote stack port forwarding end to end: the desktop forwarder core
// (src/main/portForward.ts) with Node's own WebSocket, against a real trek-server on loopback (tunnelTestServer.mjs).
// The forwarder listens on `forwardPort` (the port the fake docker publishes); the server's test-only connect sends
// each tunnel to the target on its own port, since both can't listen on one port on one machine.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { connect as netConnect } from 'node:net'
import { once } from 'node:events'
import { BIG_BODY, WS, freePort, startTunnelServer, until } from './tunnelTestServer.mjs'
import { createPortForwarder, forwardKey } from '../src/main/portForward.ts'

async function setupE2E(t) {
  let targetPort = 0
  const srv = await startTunnelServer(t, { tunnelConnect: () => netConnect(targetPort, '127.0.0.1') })
  targetPort = srv.targetPort
  const forwardPort = await freePort()
  srv.published.splice(0, srv.published.length, forwardPort)
  const events = []
  const fwd = createPortForwarder({
    WebSocket,
    entries: { get: (id) => (id === 'remote' ? { url: `http://127.0.0.1:${srv.port}` } : undefined), token: async () => srv.token },
    send: (owner, event) => events.push({ owner, event }),
    bindHosts: ['127.0.0.1']
  })
  t.after(() => fwd.ownerGone('w1'))
  const req = { serverEntryId: 'remote', projectId: srv.projectId, worktreeId: srv.worktreeId, ports: [forwardPort] }
  return { ...srv, fwd, forwardPort, events, req }
}

/** An HTTP request through the forwarded port with a browser's Host, its body as text */
const request = (port, { method = 'GET', path = '/', body } = {}) =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `app.localhost:${port}` } }, (res) => {
      let s = ''
      res.on('data', (d) => (s += d))
      res.on('end', () => resolve(s))
    })
    r.on('error', reject)
    r.end(body)
  })

test('a browser-style request through the forwarder reaches the remote target with its Host', async (t) => {
  const { fwd, forwardPort, req } = await setupE2E(t)
  const res = await fwd.forward('w1', req)
  assert.equal(res.ports[0].state, 'forwarding')
  assert.equal(await request(forwardPort), `host=app.localhost:${forwardPort}`)
})

test('a 4 MiB POST through the forwarder arrives whole', async (t) => {
  const { fwd, forwardPort, req } = await setupE2E(t)
  await fwd.forward('w1', req)
  const body = Buffer.alloc(4 * 1024 * 1024, 7)
  assert.equal(await request(forwardPort, { method: 'POST', path: '/count', body }), String(body.length))
})

test('a large body ended by the target closing reaches a slow browser whole', async (t) => {
  const { fwd, forwardPort, req } = await setupE2E(t)
  await fwd.forward('w1', req)
  const c = netConnect(forwardPort, '127.0.0.1')
  await once(c, 'connect')
  c.pause()
  c.write(`GET /big HTTP/1.0\r\nHost: app.localhost:${forwardPort}\r\n\r\n`)
  // The browser falls behind: the target has answered and closed while most of the body waits for it
  await new Promise((r) => setTimeout(r, 500))
  const chunks = []
  c.on('data', (d) => chunks.push(d))
  const closed = once(c, 'close')
  c.resume()
  await closed
  const raw = Buffer.concat(chunks)
  const split = raw.indexOf('\r\n\r\n')
  assert.match(raw.subarray(0, split).toString(), /^HTTP\/1\.1 200 /)
  const body = raw.subarray(split + 4)
  assert.equal(body.length, BIG_BODY)
  for (let i = 0; i < body.length; i += 4099) assert.equal(body[i], i % 251)
})

test('a WebSocket upgrade through the forwarder echoes', async (t) => {
  const { fwd, forwardPort, req } = await setupE2E(t)
  await fwd.forward('w1', req)
  const ws = new WS(`ws://127.0.0.1:${forwardPort}/ws`, { headers: { host: `app.localhost:${forwardPort}` } })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  ws.send('ping through the tunnel')
  const [data] = await once(ws, 'message')
  assert.equal(data.toString(), 'ping through the tunnel')
  ws.close()
})

test('once the server stops publishing the port, a new connection is refused: the owner hears it and the listener closes', async (t) => {
  const { fwd, forwardPort, req, published, events } = await setupE2E(t)
  await fwd.forward('w1', req)
  assert.equal(await request(forwardPort), `host=app.localhost:${forwardPort}`)
  published.length = 0
  // The server shares an allow-list lookup for 2 s (server/src/tunnel/sharedLookup.ts)
  await new Promise((r) => setTimeout(r, 2200))
  const c = netConnect(forwardPort, '127.0.0.1')
  c.on('error', () => {})
  await once(c, 'close')
  await until(() => events.length > 0, 'the refused event')
  assert.deepEqual(events, [
    { owner: 'w1', event: { key: forwardKey(req), ports: [{ port: forwardPort, state: 'refused', message: 'not running on the server' }] } }
  ])
  const c2 = netConnect(forwardPort, '127.0.0.1')
  const [err] = await once(c2, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})
