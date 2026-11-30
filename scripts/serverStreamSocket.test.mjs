// scripts/serverStreamSocket.test.mjs — plugin streams (iOS Simulator S1a) on a real server on loopback: an upgrade
// at a built-in plugin's `/<id>/<name>` gets that plugin's stream after the main socket's hello and token check, any
// other path still gets the main socket, and a revoked token or a throwing plugin closes only its stream.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken, revokeToken } from '../server/src/tokens.ts'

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

/** A server with the test plugin and one token, on a port the OS picks. */
async function startTestServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trek-stream-socket-'))
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => {
    token = addToken(config, 'stream-test')
  })
  const files = new ProjectStore(join(dir, 'projects'))
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files },
    { sweepStaleMoves: false, plugins: { list: [testStreamPlugin], secretsFile: join(dir, 'secrets.json'), dataDir: dir, env: {} } }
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
  const open = (path, headers = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
    sockets.push(ws)
    const messages = []
    ws.on('message', (data, isBinary) => messages.push(isBinary ? [...data] : data.toString()))
    ws.on('error', () => {})
    return { ws, messages, opened: once(ws, 'open'), closed: once(ws, 'close') }
  }
  const revoke = () => store.update((config) => revokeToken(config, 'stream-test'))
  return { port, token, open, revoke, shutdown }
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
