// scripts/simStreamE2E.test.mjs — /sim/stream on a real server on loopback (iOS Simulator S1a), with the fake trek-sim:
// boot the project's device, open the stream, say hello, get a format message and then a keyframe chunk. The harness
// is serverStreamSocket.test.mjs's (a real server with a token), plus a real repo and worktree in a project.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { darwinOnly, removeDirWhenFree } from './testPlatform.mjs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { startServer } from '../server/src/server.ts'
import { addToken } from '../server/src/tokens.ts'
import { SIM_MANIFEST } from '../plugins/sim/manifest.ts'
import { setupSim } from '../plugins/sim/server/index.ts'

const WebSocket = createRequire(new URL('../server/package.json', import.meta.url))('ws')
const FAKE = join(import.meta.dirname, 'fixtures', 'fakeTrekSim.mjs')

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' })

/** Polls `fn` every 10 ms until it is truthy, for up to 5 s. */
async function until(fn, what = 'the condition') {
  const end = Date.now() + 5000
  while (!fn()) {
    if (Date.now() > end) throw new Error(`no ${what} within 5 s`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

const hello = (token) => JSON.stringify({ type: 'hello', protocolVersion: 2, client: 'test', clientVersion: '0', token })

/** A real server with the sim plugin over the fake helper, a project over one repo and its worktree, and a token. */
async function startSimServer(t, spawnEnv) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-stream-')))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  writeFileSync(join(a, 'f'), 'x\n')
  git(a, 'add', '.')
  git(a, 'commit', '-q', '-m', 'init')
  git(a, 'worktree', 'add', '-q', '-b', 'feature-x', `${a}-feature-x`)
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { repos: [{ id: 'a', name: 'a', path: a }] })
  const store = new ConfigStore(configPath)
  let token = ''
  store.update((config) => {
    token = addToken(config, 'sim-stream-test')
  })
  const files = new ProjectStore(join(dir, 'projects'))
  const simPlugin = { manifest: SIM_MANIFEST, setup: (host) => setupSim(host, { helperCommand: process.execPath, helperArgs: [FAKE], spawnEnv, machine: { platform: 'darwin', arch: 'arm64' } }) }
  const trek = startServer(
    store,
    '1.0.0',
    { create: (hub, onSummariesChange) => new ProjectState({ hub, store: files, onSummariesChange }, files.loadAll()), store: files },
    { sweepStaleMoves: false, plugins: { list: [simPlugin], secretsFile: join(dir, 'secrets.json'), dataDir: join(dir, 'data'), env: {} } }
  )
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.terminate()
    await trek.shutdown('test over')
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
  const open = (path) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    sockets.push(ws)
    const messages = []
    ws.on('message', (data, isBinary) => messages.push(isBinary ? Buffer.from(data) : data.toString()))
    ws.on('error', () => {})
    return { ws, messages, opened: once(ws, 'open'), closed: once(ws, 'close') }
  }
  // The main socket, for requests
  const main = open('/')
  await main.opened
  main.ws.send(hello(token))
  const frames = () => main.messages.filter((m) => typeof m === 'string').map((m) => JSON.parse(m))
  await until(() => frames().some((f) => f.type === 'welcome'), 'a welcome')
  let nextId = 1
  const request = async (method, params = {}) => {
    const id = nextId++
    main.ws.send(JSON.stringify({ type: 'req', id, method, params }))
    await until(() => frames().some((f) => f.type === 'res' && f.id === id), `the answer to ${method}`)
    const res = frames().find((f) => f.type === 'res' && f.id === id)
    assert.equal(res.ok, true, `${method}: ${JSON.stringify(res)}`)
    return res.result
  }
  const { projectId } = await request('project.create', { name: 'P', repositories: [{ path: a }] })
  await trek.poller.refresh(a)
  const repo = trek.projects.require(projectId).repositories[0]
  const worktreeId = repo.worktrees.find((w) => w.path === `${a}-feature-x`).id
  await request('repo.setPluginSettings', { projectId, repoId: repo.id, pluginId: 'sim', values: { projectDevice: 'U1' } })
  return { dir, token, open, request, projectId, worktreeId, repoId: repo.id }
}

test('/sim/stream on a real server: hello, then format, then a keyframe chunk', { skip: darwinOnly('a real server lists the sim plugin only on macOS') }, async (t) => {
  const s = await startSimServer(t)
  const ids = { projectId: s.projectId, worktreeId: s.worktreeId }
  await s.request('sim.boot', ids)
  const v = s.open(`/sim/stream?projectId=${encodeURIComponent(s.projectId)}&worktreeId=${encodeURIComponent(s.worktreeId)}`)
  await v.opened
  v.ws.send(hello(s.token))
  await until(() => v.messages.length >= 2, 'format and a chunk')
  assert.equal(typeof v.messages[0], 'string')
  assert.deepEqual(JSON.parse(v.messages[0]), { type: 'format', codec: 'avc1.640032', width: 604, height: 1312, udid: 'U1' })
  assert.ok(Buffer.isBuffer(v.messages[1]))
  assert.equal(v.messages[1].readUInt32BE(0), 1, 'the first chunk is a keyframe')
  v.ws.close()
  await v.closed
})

test('/sim/stream on a real server: a shut-down device closes with 4004, the plugin off with 4005', { skip: darwinOnly('a real server lists the sim plugin only on macOS') }, async (t) => {
  const s = await startSimServer(t)
  const path = `/sim/stream?projectId=${encodeURIComponent(s.projectId)}&worktreeId=${encodeURIComponent(s.worktreeId)}`
  const off = s.open(path)
  await off.opened
  off.ws.send(hello(s.token))
  const [code, reason] = await off.closed
  assert.equal(code, 4004)
  assert.equal(String(reason), 'not booted')
  await s.request('project.updateSettings', { projectId: s.projectId, settings: { plugins: { sim: { enabled: false } } } })
  const disabled = s.open(path)
  await disabled.opened
  disabled.ws.send(hello(s.token))
  assert.equal((await disabled.closed)[0], 4005)
})

test('/sim/stream on a real server: viewer input reaches trek-sim; a rotation re-sends the format', { skip: darwinOnly('a real server lists the sim plugin only on macOS') }, async (t) => {
  const log = join(realpathSync(mkdtempSync(join(tmpdir(), 'trek-sim-input-'))), 'input.jsonl')
  t.after(() => removeDirWhenFree(join(log, '..')))
  const s = await startSimServer(t, { FAKE_SIM_INPUT_LOG: log })
  await s.request('sim.boot', { projectId: s.projectId, worktreeId: s.worktreeId })
  const v = s.open(`/sim/stream?projectId=${encodeURIComponent(s.projectId)}&worktreeId=${encodeURIComponent(s.worktreeId)}`)
  await v.opened
  v.ws.send(hello(s.token))
  await until(() => v.messages.length >= 2, 'format and a chunk')
  const events = [
    { t: 'touch', phase: 'down', x: 0.25, y: 0.5 },
    { t: 'touch', phase: 'up', x: 0.25, y: 0.5 },
    { t: 'rotate', to: 'landscapeLeft' }
  ]
  for (const e of events) v.ws.send(JSON.stringify(e))
  const logged = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  await until(() => logged().length === 3, 'three input requests')
  assert.deepEqual(logged().map((r) => ({ op: r.op, udid: r.udid, event: r.event })), events.map((event) => ({ op: 'input', udid: 'U1', event })))
  const formats = () => v.messages.filter((m) => typeof m === 'string').map((m) => JSON.parse(m))
  await until(() => formats().length === 2, 'a second format')
  assert.deepEqual(formats()[1], { type: 'format', codec: 'avc1.640032', width: 1312, height: 604, udid: 'U1' })
  const at = v.messages.indexOf(v.messages.filter((m) => typeof m === 'string')[1])
  await until(() => v.messages.length > at + 1, 'a chunk after it')
  assert.equal(v.messages[at + 1].readUInt32BE(0), 1, 'the next chunk is a keyframe')
  v.ws.close()
  await v.closed
})
