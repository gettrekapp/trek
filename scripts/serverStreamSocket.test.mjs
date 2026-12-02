// scripts/serverStreamSocket.test.mjs — plugin streams (iOS Simulator S1a) on a real server on loopback: an upgrade
// at a built-in plugin's `/<id>/<name>` gets that plugin's stream after the main socket's hello and token check, any
// other path still gets the main socket, and a revoked token or a throwing plugin closes only its stream. An upgrade
// whose target doesn't parse as a URL doesn't take the server down.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { connect as netConnect, createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken, listTokens, revokeToken } from '../server/src/tokens.ts'

// The `ws` client: it can send an Authorization header, which Node's own WebSocket cannot.
const WebSocket = createRequire(new URL('../server/package.json', import.meta.url))('ws')

/** What the test plugin's streams saw */
const seen = { messages: [], closes: 0 }

const testStreamPlugin = {
  manifest: { id: 'tst', version: '1.0.0', name: 'tst', description: '', defaultEnabled: true },
  setup: () => ({
    handlers: {},
    streams: {
      echo: (socket, ctx) => {
        socket.send(JSON.stringify({ type: 'format', q: ctx.query.get('x'), caller: typeof ctx.caller }))
        socket.send(new Uint8Array([1, 2, 3]))
        socket.onMessage((text) => {
          seen.messages.push(text)
          if (text === 'throw') throw new Error('listener boom')
          socket.send(`echo:${text}`)
        })
        socket.onClose(() => {
          seen.closes += 1
        })
      },
      boom: () => {
        throw new Error('handler boom')
      },
      goingaway: (socket) => {
        setTimeout(() => socket.close(1001, 'server shutting down'), 10)
      },
      badclose: (socket) => {
        // 1005 is reserved (never sent): ws throws on it
        setTimeout(() => socket.close(1005, 'bad'), 10)
      }
    }
  })
}

/** Polls `fn` every 10 ms until it is truthy, for up to 3 s. */
async function until(fn, what = 'the condition') {
  const end = Date.now() + 3000
  while (!fn()) {
    if (Date.now() > end) throw new Error(`no ${what} within 3 s`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** A port nothing listens on now. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

/**
 * A server with the test plugin and one token, (`web`) with the web client on, on a port the OS picks. `local`: a Local server with phone access
 * (its Tailscale address stood in for by 127.0.0.1) and the `local` token, as serverPhoneListener.test.mjs.
 */
async function startTestServer(t, { local = false, web = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-stream-socket-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => {
    token = addToken(config, 'stream-test')
  })
  let localToken = ''
  if (local) store.update((config) => { localToken = addToken(config, 'local') })
  const files = new ProjectStore(join(dir, 'projects'))
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files },
    {
      sweepStaleMoves: false,
      plugins: { list: [testStreamPlugin], secretsFile: join(dir, 'secrets.json'), dataDir: dir, env: {} },
      ...(web ? { web: { bundle: new Map() } } : {}),
      ...(local ? { local: true, onStopRequest: () => {}, phoneAccess: { address: () => '127.0.0.1', recheckMs: 3_600_000 } } : {})
    }
  )
  const sockets = []
  let down = false
  const shutdown = async (reason) => {
    if (down) return
    down = true
    await trek.shutdown(reason)
  }
  t.after(async () => {
    for (const ws of sockets) ws.terminate()
    await shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    store.close()
    files.close()
    await removeDirWhenFree(dir)
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const port = trek.httpServer.address().port
  const open = (path, headers = {}, onPort = port) => {
    const ws = new WebSocket(`ws://127.0.0.1:${onPort}${path}`, { headers })
    sockets.push(ws)
    const messages = []
    ws.on('message', (data, isBinary) => messages.push(isBinary ? [...data] : data.toString()))
    ws.on('error', () => {})
    /** The HTTP status of a refused upgrade */
    const refused = new Promise((resolve) =>
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode)
        // With this listener ws leaves the refused handshake to us: end it, so `opened` and `closed` settle.
        ws.terminate()
      })
    )
    const opened = once(ws, 'open')
    const closed = once(ws, 'close')
    // A refused upgrade errors both: awaiting them still throws, but an un-awaited one is no unhandled rejection.
    opened.catch(() => {})
    closed.catch(() => {})
    return { ws, messages, opened, closed, refused }
  }
  const revoke = () => store.update((config) => revokeToken(config, 'stream-test'))
  /** A main socket, signed in with `withToken`: its `request(method, params)` answers */
  const mainSocket = async (withToken = token) => {
    const s = open('/')
    await s.opened
    s.ws.send(hello(withToken))
    const frames = () => s.messages.filter((m) => typeof m === 'string').map((m) => JSON.parse(m))
    await until(() => frames().some((f) => f.type === 'welcome'), 'a welcome')
    let nextId = 1
    const request = async (method, params = {}) => {
      const id = nextId++
      s.ws.send(JSON.stringify({ type: 'req', id, method, params }))
      await until(() => frames().some((f) => f.type === 'res' && f.id === id), `the answer to ${method}`)
      return frames().find((f) => f.type === 'res' && f.id === id)
    }
    return { ...s, request }
  }
  const tokenCount = () => listTokens(store.config).length
  return { port, token, localToken, open, revoke, shutdown, mainSocket, tokenCount }
}

const hello = (token) => JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token })

test('a stream socket gets text and binary after a good hello', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/echo?x=7')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  assert.deepEqual(JSON.parse(s.messages[0]), { type: 'format', q: '7', caller: 'string' })
  assert.deepEqual(s.messages[1], [1, 2, 3])
  s.ws.send('hi')
  await until(() => s.messages.includes('echo:hi'), 'the echo')
  s.ws.close()
  await s.closed
})

test('the Authorization header signs a stream socket in', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/echo', { authorization: `Bearer ${token}` })
  await s.opened
  s.ws.send(hello(undefined))
  await until(() => s.messages.length >= 2, 'format and binary')
  s.ws.close()
})

test('a bad token closes a stream socket with 4003, after the delay', async (t) => {
  const { open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  const sent = Date.now()
  s.ws.send(hello('nope'))
  const [code] = await s.closed
  assert.equal(code, 4003)
  assert.ok(Date.now() - sent >= 400, 'closed after the bad-token delay')
  assert.deepEqual(s.messages, [])
})

test('binary before hello closes a stream socket with 1003', async (t) => {
  const { open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(Buffer.from([1]))
  const [code] = await s.closed
  assert.equal(code, 1003)
})

test('binary after hello closes a stream socket with 1003', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  s.ws.send(Buffer.from([1]))
  const [code] = await s.closed
  assert.equal(code, 1003)
})

test('a frame other than hello first closes a stream socket', async (t) => {
  const { open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(JSON.stringify({ type: 'req', id: 1, method: 'x' }))
  const [code] = await s.closed
  assert.equal(code, 4001)
})

test('an unknown /<id>/<name> path still reaches the main socket (behaviour unchanged)', async (t) => {
  const { token, open } = await startTestServer(t)
  for (const path of ['/some/proxy/path', '/tst/nope', '/tst/echo/', '/']) {
    const s = open(path)
    await s.opened
    s.ws.send(hello(token))
    await until(() => s.messages.some((m) => typeof m === 'string' && JSON.parse(m).type === 'welcome'), `a welcome on ${path}`)
    s.ws.close()
  }
})

test('revoking the token closes its stream sockets', async (t) => {
  const { token, open, revoke } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  const closesBefore = seen.closes
  revoke()
  const [code] = await s.closed
  assert.equal(code, 4003)
  await until(() => seen.closes > closesBefore, "the plugin's close listener")
  // A stream socket never hears the main socket's events.
  assert.ok(s.messages.slice(2).every((m) => typeof m !== 'string' || JSON.parse(m).type !== 'event'))
})

test('a throwing stream handler closes its socket with 1011, and the server keeps serving', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/boom')
  await s.opened
  s.ws.send(hello(token))
  const [code] = await s.closed
  assert.equal(code, 1011)
  const again = open('/tst/echo')
  await again.opened
  again.ws.send(hello(token))
  await until(() => again.messages.length >= 2, 'format and binary on a second socket')
  again.ws.close()
})

test("a throwing message listener closes nothing", async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  s.ws.send('throw')
  s.ws.send('after')
  await until(() => s.messages.includes('echo:after'), 'the echo after the throw')
  assert.equal(s.ws.readyState, WebSocket.OPEN)
  s.ws.close()
})

test('shutdown closes stream sockets with 1001', async (t) => {
  const { token, open, shutdown } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  await shutdown('test')
  const [code] = await s.closed
  assert.equal(code, 1001)
})

test('an upgrade whose target does not parse as a URL does not take the server down', async (t) => {
  const { port, token, open } = await startTestServer(t)
  for (const target of ['http://a:99999/', 'http://[zz]/']) {
    const raw = netConnect(port, '127.0.0.1')
    raw.on('error', () => {})
    await once(raw, 'connect')
    raw.write(
      `GET ${target} HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    )
    // Whatever the answer (a 101 from the main socket, or a 400), the server answers it and lives.
    await Promise.race([once(raw, 'data'), once(raw, 'close'), new Promise((r) => setTimeout(r, 500))])
    raw.destroy()
  }
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary after the bad targets')
  s.ws.close()
})

test('a stream peer that goes away without a close fires the plugin\'s onClose', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  const closesBefore = seen.closes
  s.ws.terminate()
  await until(() => seen.closes > closesBefore, "the plugin's close listener")
})

test('a plugin closing its stream with a bad code closes it with 1011, and nothing crashes', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/badclose')
  await s.opened
  s.ws.send(hello(token))
  const [code] = await s.closed
  assert.equal(code, 1011)
  const again = open('/tst/echo')
  await again.opened
  again.ws.send(hello(token))
  await until(() => again.messages.length >= 2, 'format and binary on a second socket')
  again.ws.close()
})

test('a stream hello with only a pairing code is refused (4003) and mints no token', async (t) => {
  const { open, mainSocket, tokenCount } = await startTestServer(t)
  const main = await mainSocket()
  const created = await main.request('pairing.create', { name: '' })
  assert.equal(created.ok, true, JSON.stringify(created))
  const before = tokenCount()
  const s = open('/tst/echo')
  await s.opened
  s.ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'trek-mobile', clientVersion: '0', pairingCode: created.result.code, deviceName: 'Phone' }))
  const [code] = await s.closed
  assert.equal(code, 4003)
  assert.deepEqual(s.messages, [])
  assert.equal(tokenCount(), before, 'no token minted')
})

test('an unsupported protocol version closes a stream socket as the main socket does', async (t) => {
  const { token, open } = await startTestServer(t)
  const stream = open('/tst/echo')
  const main = open('/')
  await Promise.all([stream.opened, main.opened])
  const v1 = JSON.stringify({ type: 'hello', protocolVersion: 1, client: 'test', clientVersion: '0', token })
  stream.ws.send(v1)
  main.ws.send(v1)
  const [[streamCode, streamReason], [mainCode, mainReason]] = await Promise.all([stream.closed, main.closed])
  assert.equal(streamCode, 4002)
  assert.equal(streamCode, mainCode)
  assert.equal(String(streamReason), String(mainReason))
})

test('the local token never opens a stream through the phone listener (it does on the main one)', async (t) => {
  const { localToken, open, mainSocket } = await startTestServer(t, { local: true })
  const phonePort = await freePort()
  const app = await mainSocket(localToken)
  const on = await app.request('phoneAccess.set', { enabled: true, port: phonePort })
  assert.equal(on.ok, true, JSON.stringify(on))
  const inHello = open('/tst/echo', {}, phonePort)
  await inHello.opened
  inHello.ws.send(hello(localToken))
  assert.equal((await inHello.closed)[0], 4003, 'the local token in the hello')
  const inHeader = open('/tst/echo', { authorization: `Bearer ${localToken}` }, phonePort)
  await inHeader.opened
  inHeader.ws.send(hello(undefined))
  assert.equal((await inHeader.closed)[0], 4003, 'the local token in the Authorization header')
  // On the main listener, the local token opens it.
  const direct = open('/tst/echo')
  await direct.opened
  direct.ws.send(hello(localToken))
  await until(() => direct.messages.length >= 2, 'format and binary on the main listener')
  direct.ws.close()
  await app.request('phoneAccess.set', { enabled: false })
})

test('a plugin may close its stream with 1001', async (t) => {
  const { token, open } = await startTestServer(t)
  const s = open('/tst/goingaway')
  await s.opened
  s.ws.send(hello(token))
  const [code, reason] = await s.closed
  assert.equal(code, 1001)
  assert.equal(String(reason), 'server shutting down')
})

// ---- The web client on: the Origin rule (iOS Simulator S5) ---------------------------------------
// The phone app's Simulator page is an inline about:blank WebView page: its socket sends `Origin: null`.

test('with web on, a stream upgrade with Origin: null and a good token in its hello signs in', async (t) => {
  const { token, open } = await startTestServer(t, { web: true })
  const s = open('/tst/echo', { origin: 'null' })
  await s.opened
  s.ws.send(hello(token))
  await until(() => s.messages.length >= 2, 'format and binary')
  s.ws.send('hi')
  await until(() => s.messages.includes('echo:hi'), 'the echo')
  s.ws.close()
})

test('with web on, a stream upgrade from another site is still refused 403', async (t) => {
  const { open } = await startTestServer(t, { web: true })
  const s = open('/tst/echo', { origin: 'https://evil.example' })
  assert.equal(await s.refused, 403)
})

test('with web on, a stream upgrade with Origin: null and no token, or a bad one, is closed unauthorized', async (t) => {
  const { open } = await startTestServer(t, { web: true })
  for (const bad of [undefined, 'nope']) {
    const s = open('/tst/echo', { origin: 'null' })
    await s.opened
    s.ws.send(hello(bad))
    const [code] = await s.closed
    assert.equal(code, 4003)
    assert.deepEqual(s.messages, [])
  }
})

test('with web on, the main socket with Origin: null is still refused 403', async (t) => {
  const { open } = await startTestServer(t, { web: true })
  const s = open('/', { origin: 'null' })
  assert.equal(await s.refused, 403)
})
