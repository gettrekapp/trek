// scripts/tunnelTestServer.mjs — a real trek-server on loopback for the remote stack port forwarding tests
// (serverTunnel.test.mjs, and the desktop forwarder's end-to-end test): one token, a real git repo registered as a
// project, a fake `machine` whose docker publishes the target's port under that repo, and the target itself, an
// HTTP server on 127.0.0.1 that answers `host=<Host>` on GET /, BIG_BODY bytes ended by close on GET /big, the byte
// count of a POST /count, and echoes
// WebSocket messages on /ws. Nothing here runs docker.
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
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

const requireServer = createRequire(new URL('../server/package.json', import.meta.url))
/** The `ws` package (client and server): it can send headers, which Node's own WebSocket cannot */
export const WS = requireServer('ws')

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

/** Polls `fn` every 10 ms until it is truthy, for up to `ms`. */
export async function until(fn, what = 'the condition', ms = 5000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error(`no ${what} within ${ms} ms`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** A port nothing listens on now. */
export const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

export const hello = (token) => JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token })

/** The size of the target's GET /big body */
export const BIG_BODY = 4 * 1024 * 1024

/**
 * The target service a worktree's container would publish, on 127.0.0.1 at a port the OS picks. POST /slow-count
 * stops reading the body for `slowMs` first (TCP backpressure all the way back to the tunnel).
 */
async function startTarget(slowMs) {
  const server = createHttpServer((req, res) => {
    if (req.method === 'POST' && (req.url === '/count' || req.url === '/slow-count')) {
      if (req.url === '/slow-count') {
        req.pause()
        setTimeout(() => req.resume(), slowMs)
      }
      let count = 0
      req.on('data', (chunk) => {
        count += chunk.length
      })
      req.on('end', () => {
        const body = String(count)
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) })
        res.end(body)
      })
      return
    }
    if (req.method === 'GET' && req.url === '/big') {
      // BIG_BODY bytes (i % 251), no length: the body ends when the target closes (an HTTP/1.0 request's answer)
      const body = Buffer.alloc(BIG_BODY)
      for (let i = 0; i < body.length; i++) body[i] = i % 251
      res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' })
      res.end(body)
      return
    }
    const body = `host=${req.headers.host}`
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  const wss = new WS.WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') return void socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }))
    })
  })
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    server.closeAllConnections()
    await new Promise((r) => server.close(() => r()))
  }
  return { port: server.address().port, close }
}

/**
 * A server with one token and a project of one real repo, whose (fake) docker publishes the target's port under the
 * repo. `published`: the ports the fake docker lists (push to it to allow more). `tunnelConnect`: the server's
 * test-only connect. `local`: a Local server with phone access (its Tailscale address stood in for by 127.0.0.1)
 * and the `local` token. `heartbeatMs`: the tunnels' ping interval (test-only). `slowMs`: how long the target's
 * POST /slow-count stops reading. `lookups()`: how many times the fake docker was asked for its containers.
 */
export async function startTunnelServer(t, { tunnelConnect, local = false, heartbeatMs, slowMs = 1000 } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-tunnel-')))
  const repo = join(dir, 'repos', 'a')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv })
  execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'], { env: gitEnv })
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [{ id: 'a', name: 'a', path: repo }] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => {
    token = addToken(config, 'tunnel-test')
  })
  let localToken = ''
  if (local) store.update((config) => { localToken = addToken(config, 'local') })
  const target = await startTarget(slowMs)
  const published = [target.port]
  let lookupCount = 0
  /** Set: `docker ps` fails (with this error) */
  const docker = { fails: null }
  const machine = {
    stacks: { status: async () => ({ available: false, containers: 0, upRunning: false, stopping: false, hasAdmin: false, created: false }) },
    publishedContainers: async () => {
      lookupCount += 1
      if (docker.fails) throw docker.fails
      return [{ workingDir: repo, service: 'web', ports: [...published] }]
    }
  }
  const files = new ProjectStore(join(dir, 'projects'))
  let projects
  const trek = startServer(
    store,
    '1.0.0',
    {
      create: (hub, onSummariesChange) => (projects = new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll())),
      store: files
    },
    {
      sweepStaleMoves: false,
      machine,
      ...(tunnelConnect ? { tunnelConnect } : {}),
      ...(heartbeatMs ? { tunnelHeartbeatMs: heartbeatMs } : {}),
      ...(local ? { local: true, onStopRequest: () => {}, phoneAccess: { address: () => '127.0.0.1', recheckMs: 3_600_000 } } : {})
    }
  )
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.terminate()
    await trek.shutdown('test over')
    trek.httpServer.closeAllConnections()
    trek.sessions.terminals.forceKillAll()
    await target.close()
    store.close()
    files.close()
    await removeDirWhenFree(dir)
  })
  await new Promise((done, reject) => {
    trek.httpServer.once('error', reject)
    trek.httpServer.listen(0, '127.0.0.1', done)
  })
  const port = trek.httpServer.address().port
  const projectId = projects.create('P', [{ registered: { id: 'a', name: 'a', path: repo }, name: undefined }])
  await trek.poller.refresh(repo)
  const mainRow = () => projects.require(projectId).repositories[0]?.worktrees.find((w) => w.isMain)
  await until(() => mainRow(), 'the main worktree row')
  const worktreeId = mainRow().id

  /** A `ws` client socket to `path` on `onPort` (default the main listener), recording what it hears */
  const open = (path, headers = {}, onPort = port) => {
    const ws = new WS(`ws://127.0.0.1:${onPort}${path}`, { headers })
    sockets.push(ws)
    const messages = []
    ws.on('message', (data, isBinary) => messages.push(isBinary ? Buffer.from(data) : data.toString()))
    ws.on('error', () => {})
    /** The HTTP status of a refused upgrade */
    const refused = new Promise((resolve) =>
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode)
        ws.terminate()
      })
    )
    const opened = once(ws, 'open')
    const closed = once(ws, 'close')
    opened.catch(() => {})
    closed.catch(() => {})
    /** The bytes received after `ready`, as one buffer */
    const bytes = () => Buffer.concat(messages.filter((m) => Buffer.isBuffer(m)))
    return { ws, messages, opened, closed, refused, bytes }
  }
  const tunnelPath = (p, wt = worktreeId) => `/_tunnel?projectId=${projectId}&worktreeId=${wt}&port=${p}`
  /** A tunnel to `targetPort` (or `p`), its hello sent with `withToken` */
  const tunnel = async (p = target.port, withToken = token) => {
    const s = open(tunnelPath(p))
    await s.opened
    s.ws.send(hello(withToken))
    return s
  }
  const revoke = () => store.update((config) => revokeToken(config, 'tunnel-test'))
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
  return {
    trek,
    port,
    url: `ws://127.0.0.1:${port}`,
    token,
    localToken,
    repo,
    projectId,
    worktreeId,
    targetPort: target.port,
    closeTarget: target.close,
    published,
    docker,
    lookups: () => lookupCount,
    open,
    tunnelPath,
    tunnel,
    revoke,
    mainSocket
  }
}
