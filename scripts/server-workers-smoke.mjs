// scripts/server-workers-smoke.mjs — worker servers (plan 1a): one project on two servers, node only.
//
// Run: npm run smoke:server-workers   (builds the server, then runs this script)
//
// Two plain `trek-server start`s on loopback, home and worker, each with its own HOME, config,
// token and data dir, its own clone of one bare origin in the temp dir, a fake agent as Claude, and
// the not-signed-in stub gh every smoke gets (smokeGh.mjs). The client is the shared SDK
// (ServerConnection + TopicMirror) on Node's global WebSocket. It checks:
//   - both welcomes list worker; home has a project on its clone, the worker none;
//   - server.mintWorkerToken on the worker names the token worker-Home-<8 hex>;
//   - project.attachWorker on home connects: workerStatus connected with the worker's load, homeLoad;
//     the worker's hidden project is in neither its server topic nor its project.list;
//   - Auto places a new worktree on the worker (home runs an agent, the worker none): the row in
//     home's topic has server.id, the folder is beside the worker's clone, not home's; the same
//     branch on home is CONFLICT;
//   - a session on the worker row through home: a w<n>: pty id, attach replays the agent's banner,
//     a write echoes back on the prefixed id; a second client attaching gets its own replay, the
//     first none;
//   - worktree.changes and review.add through home; worktree.discard is refused with reason worker;
//   - 2a, the worker's agents use home's MCP: on the worker's loopback MCP (endpoint and token from
//     the Claude config file the worker writes for its hidden project, <data>/mcp/<id>.json; home's
//     the same way), initialize has home's instructions, tools/list is home's by names,
//     list_worktrees lists home's rows, get_current_session finds the worker session with server.name,
//     start_stack is not offered, a home session's terminalId is FORBIDDEN for get_current_session (the
//     caller) but read_terminal on it (its target) works; the hidden project is saved with
//     workerOf.bridged; home stopped: "home server is not connected" within 5 s; home restarted on its
//     port and data: the call works within 30 s;
//   - the worker stopped: the row turns serverOffline, its session has no ptyId, workerStatus
//     offline, worktree.dirty NOT_CONNECTED; restarted: connected again, the row back;
//   - session.close and worktree.remove through home; project.detachWorker clears workers.
//   - server labels (L; TREK_SERVER_TEST_LABELS fixes each server's detected labels): home's server.labels,
//     the worker's labels in workerStatus, project.setWorkerTags, worktree.create requires placing on the
//     worker, NO_MATCHING_SERVER naming both servers, tags cleared and the worktree removed.
//
// Prints SERVER WORKERS SMOKE PASS (n checks) or SERVER WORKERS SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ServerConnection, TopicMirror, globalSocketFactory } from '../src/shared/client/index.ts'
import { realPath } from '../src/host/pathContainment.ts'
import { killIfOurs } from './smokeTeardown.mjs'
import { homeEnv } from './smokeShell.mjs'
import { writeFakeAgent, isFakeAgentCommand } from './fakeAgent.mjs'

const WATCHDOG_MS = 120_000
const DAEMON_READY_MS = 15_000

const checks = []
const failedChecks = []
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  checks.push(ok)
  if (!ok) failedChecks.push(name)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Polls `fn` until its value equals `expected` (JSON) or `ms` passes; returns the last value. */
const until = async (fn, expected, ms = 10_000) => {
  const deadline = Date.now() + ms
  let value = await fn()
  while (JSON.stringify(value) !== JSON.stringify(expected) && Date.now() < deadline) {
    await sleep(100)
    value = await fn()
  }
  return value
}
/** A request's error as `{code, reason}`, or 'ok' when it succeeded. */
const outcome = (promise) =>
  promise.then(
    () => 'ok',
    (err) => ({ code: err.code ?? String(err), ...(err.details?.reason ? { reason: err.details.reason } : {}) })
  )

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workers-smoke-')))
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (...args) => execFileSync('git', ['-c', 'user.name=c', '-c', 'user.email=c@c', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8', env: gitEnv })

const BANNER = 'FAKE_AGENT_BANNER'
const agentPids = join(work, 'agent-pids')
// Prints its banner, echoes what it reads as ECHO:<text>, lingers.
const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(agentPids)}, process.pid + '\\n')`,
    `console.log(${JSON.stringify(BANNER)})`,
    "process.stdin.on('data', (d) => process.stdout.write('ECHO:' + String(d).trim() + '\\n'))",
    'setTimeout(() => {}, 300_000)'
  ].join('\n')
)

const origin = join(work, 'origin.git')
git('init', '-q', '--bare', origin)

/** One server's files: its HOME (with its clone), config, token and data dir. */
function serverFiles(name, label) {
  const home = join(work, `${name}-home`)
  const data = join(work, `${name}-data`)
  mkdirSync(home, { recursive: true })
  mkdirSync(data, { recursive: true })
  const repo = join(home, 'repos', 'app')
  const token = randomBytes(16).toString('base64url')
  const configPath = join(work, `${name}-config.json`)
  return { name, label, home, data, repo, token, configPath, port: 0, proc: null, labels: '' }
}
const H = serverFiles('home', 'Home')
const W = serverFiles('worker', 'Worker')
// Server labels (L): fixed detected labels per server (TREK_SERVER_TEST_LABELS), not this machine's probes.
H.labels = 'linux,x64'
W.labels = 'macos,macos:26.1,xcode,xcode:27.2'
git('init', '-q', '-b', 'main', H.repo)
writeFileSync(join(H.repo, 'README'), 'one\n')
git('-C', H.repo, 'add', '.')
git('-C', H.repo, 'commit', '-q', '-m', 'init')
git('-C', H.repo, 'remote', 'add', 'origin', origin)
git('-C', H.repo, 'push', '-q', 'origin', 'main')
git('clone', '-q', origin, W.repo)
for (const s of [H, W]) {
  const tokenHash = createHash('sha256').update(s.token, 'utf8').digest('hex')
  // `trek-server start` gives the config a serverId (ensureIdentity): the hub needs one.
  writeFileSync(s.configPath, JSON.stringify({ name: s.label, tokenHash, repos: [{ id: 'app', name: 'app', path: s.repo }], llm: { providers: { claude: { command: fakeAgent } } } }))
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const sdks = []
let exitCode = 1
let finished = false
const stopDaemon = async (s) => {
  const d = s.proc
  if (!d || d.exitCode !== null || d.signalCode !== null) return
  const exited = new Promise((r) => d.once('exit', r))
  d.kill()
  await Promise.race([exited, sleep(5000).then(() => d.kill('SIGKILL'))])
}
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  for (const sdk of sdks) sdk.close()
  for (const s of [H, W]) await stopDaemon(s)
  const pids = existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').map(Number) : []
  for (const pid of pids) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  for (const s of [H, W]) spawnSync('git', ['-C', s.repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 && failedChecks.length === 0
    ? `SERVER WORKERS SMOKE PASS (${checks.length} checks)`
    : `SERVER WORKERS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
  process.exit(exitCode === 0 && failedChecks.length === 0 ? 0 : 1)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(`interrupted (${signal})`))
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

/** Starts (or restarts, on the same port) one server's daemon. */
async function startDaemon(s) {
  if (!s.port) s.port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', s.configPath, '--port', String(s.port), '--data-dir', s.data], {
      cwd: join(root, 'server'),
      env: { ...gitEnv, ...homeEnv(s.home), XDG_STATE_HOME: join(s.home, '.local', 'state'), SHELL: '/bin/sh', TREK_SERVER_TEST_LABELS: s.labels },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    s.proc = d
    let output = ''
    const timer = setTimeout(() => reject(new Error(`trek-server ${s.name} did not start:\n${output}`)), DAEMON_READY_MS)
    d.stdout.on('data', (b) => {
      output += b
      if (/listening on ws:\/\//.test(output)) {
        clearTimeout(timer)
        resolve()
      }
    })
    d.stderr.on('data', (b) => {
      output += b
      process.stderr.write(`[${s.name}] ${b}`)
    })
    d.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`trek-server ${s.name} exited (${code}):\n${output}`))
    })
  })
  return `ws://127.0.0.1:${s.port}`
}

/** A client connection; `events` records every event frame. */
async function client(s, name) {
  const sdk = new ServerConnection({ url: `ws://127.0.0.1:${s.port}`, token: s.token, createSocket: globalSocketFactory, client: name })
  sdks.push(sdk)
  const events = []
  sdk.on('event', (e) => events.push(e))
  sdk.connect()
  await until(() => sdk.status, 'connected', 5000)
  await until(() => sdk.welcome !== null, true, 5000)
  return { sdk, events, mirror: new TopicMirror(sdk) }
}

/** Keeps `topic`'s latest state from `c.mirror`; `.get()` is the snapshot (or null). */
function follow(c, topic) {
  const box = { state: null, error: null }
  box.stop = c.mirror.subscribe(topic, (u) => {
    if ('error' in u) box.error = u.error
    else box.state = u
  })
  box.get = () => box.state?.snapshot ?? null
  return box
}

/** How many fake agents have started (each appends its pid). */
const agentCount = () => (existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').filter(Boolean).length : 0)

/** `pty.data` text on `ptyId` in `events` from index `from`, replay or live. */
const ptyText = (events, ptyId, { replay, from = 0 } = {}) =>
  events
    .slice(from)
    .filter((e) => e.event === 'pty.data' && e.payload.ptyId === ptyId && (replay === undefined || Boolean(e.payload.replay) === replay))
    .map((e) => e.payload.data)
    .join('')

/**
 * A project's loopback MCP endpoint and token, from the Claude config file its server writes for its
 * agents (`<data>/mcp/<projectId>.json`, server/src/mcp/access.ts). `projectId` undefined: the one
 * project with a Claude file there (the worker's hidden project). Read fresh: a server start makes new ones.
 */
function mcpAccess(s, projectId) {
  const dir = join(s.data, 'mcp')
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json') && !/\.(codex|gemini)\.json$/.test(n)) : []
  const name = projectId === undefined ? (names.length === 1 ? names[0] : undefined) : names.find((n) => n === `${projectId}.json`)
  if (!name) return null
  const server = JSON.parse(readFileSync(join(dir, name), 'utf8')).mcpServers['trek-dev']
  return { projectId: name.slice(0, -'.json'.length), url: server.url, authorization: server.headers.Authorization }
}
let rpcId = 0
/** One JSON-RPC request to an MCP endpoint; its result, or `{rpcError}`. */
async function mcp(access, method, params = {}) {
  const res = await fetch(access.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: access.authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(10_000)
  })
  const body = await res.json()
  return body.error ? { rpcError: body.error } : body.result
}
/** tools/call: `{isError, text}` (a failed request: isError with its message). */
const callTool = (access, name, args = {}) =>
  mcp(access, 'tools/call', { name, arguments: args }).then(
    (r) => (r.rpcError ? { isError: true, text: String(r.rpcError.message) } : { isError: r.isError === true, text: r.content.map((c) => c.text ?? '').join('') }),
    (err) => ({ isError: true, text: `request failed: ${err.message}` })
  )

try {
  // ---- 1-2. Two servers; a project on home's clone -----------------------------
  await startDaemon(H)
  const workerUrl = await startDaemon(W)
  const home = await client(H, 'workers-smoke')
  let worker = await client(W, 'workers-smoke')
  check('both welcomes list worker', [home.sdk.welcome.capabilities.includes('worker'), worker.sdk.welcome.capabilities.includes('worker')], [true, true])

  const { projectId } = await home.sdk.request('project.create', { name: 'Split', repositories: [{ path: H.repo }] })
  const homeTopic = follow(home, `project:${projectId}`)
  await until(() => homeTopic.get() !== null, true, 5000)
  const repoId = homeTopic.get().repositories[0].id
  check('home has the project; the worker none', [(await home.sdk.request('project.list', {})).length, (await worker.sdk.request('project.list', {})).length], [1, 0])

  // ---- 3. The worker mints home's token ----------------------------------------
  const minted = await worker.sdk.request('server.mintWorkerToken', { homeServerId: home.sdk.welcome.serverId, homeName: 'Home' })
  check('server.mintWorkerToken names the token worker-Home-<8 hex>', /^worker-Home-[0-9a-f]{8}$/.test(minted.name) && typeof minted.token === 'string' && minted.token.length > 0, true)

  // ---- 4. Attach -----------------------------------------------------------
  const { workerId } = await home.sdk.request('project.attachWorker', { projectId, url: workerUrl, token: minted.token })
  const statusOf = () => homeTopic.get()?.workerStatus?.[workerId]
  check('attachWorker: connected within 10 s', await until(() => statusOf()?.state, 'connected'), 'connected')
  check('attachWorker: the worker load and homeLoad are published', await until(() => [(statusOf()?.load?.cpus ?? 0) >= 1, (homeTopic.get()?.homeLoad?.cpus ?? 0) >= 1], [true, true]), [true, true])
  check('attachWorker: workers lists the entry', homeTopic.get().workers.map((w) => [w.id, w.url, w.accepting]), [[workerId, new URL(workerUrl).href, true]])

  // ---- 5. The worker's hidden project ----------------------------------------
  const { snapshot: workerServer } = await worker.sdk.request('sub.subscribe', { topic: 'server' })
  await worker.sdk.request('sub.unsubscribe', { topic: 'server' })
  check("the worker's server topic lists no project; project.list is []", [workerServer.projects, await worker.sdk.request('project.list', {})], [[], []])

  // ---- 5b. Server labels (L) ----------------------------------------------------
  check("home's server.labels: detected is TREK_SERVER_TEST_LABELS", await until(async () => (await home.sdk.request('server.labels', {})).detected, ['linux', 'x64'], 5000), ['linux', 'x64'])
  check("home's topic: the worker's workerStatus labels include xcode:27.2", await until(() => statusOf()?.labels?.detected?.includes('xcode:27.2') ?? false, true, 5000), true)
  const tagged = await home.sdk.request('project.setWorkerTags', { projectId, workerId, tags: ['gpu'] })
  check("project.setWorkerTags answers custom ['gpu'] and home's topic shows it within 5 s", [tagged.custom, await until(() => statusOf()?.labels?.custom, ['gpu'], 5000)], [['gpu'], ['gpu']])
  const needsXcode = await home.sdk.request('worktree.create', { projectId, repoId, branch: 'smoke-labels', createBranch: true, requires: ['xcode>=27'] })
  check('worktree.create requires xcode>=27: placed on the worker', needsXcode.server, workerId)
  const noMatch = await home.sdk.request('worktree.create', { projectId, repoId, branch: 'smoke-labels-2', createBranch: true, requires: ['gpu', 'linux'] }).then(
    () => ({ code: 'ok', message: '' }),
    (err) => ({ code: err.code ?? String(err), message: String(err.message) })
  )
  check('worktree.create requires gpu, linux: NO_MATCHING_SERVER naming both servers', [noMatch.code, noMatch.message.includes(H.label), noMatch.message.includes(W.label)], ['NO_MATCHING_SERVER', true, true])
  await home.sdk.request('project.setWorkerTags', { projectId, workerId, tags: [] })
  await home.sdk.request('worktree.remove', { projectId, worktreeId: needsXcode.worktreeId, force: true })
  check("tags cleared and the labels worktree removed: home's topic has neither", await until(() => [statusOf()?.labels?.custom, homeTopic.get()?.repositories[0].worktrees.some((w) => w.branch === 'smoke-labels')], [[], false], 5000), [[], false])

  // ---- 6. Auto placement -----------------------------------------------------
  const homeMain = homeTopic.get().repositories[0].worktrees.find((w) => w.isMain)
  const mainSession = await home.sdk.request('session.start', { projectId, worktreeId: homeMain.id, cols: 80, rows: 24, title: 'home agent' })
  check("home's agent is running", await until(() => agentCount(), 1, 5000), 1)
  const created = await home.sdk.request('worktree.create', { projectId, repoId, branch: 'feat-w', createBranch: true, server: 'auto' })
  check('worktree.create auto: placed on the worker (home runs an agent, the worker none)', created.server, workerId)
  check("homeLoad shows home's agent once Auto has read it", await until(() => homeTopic.get()?.homeLoad?.runningAgents, 1, 5000), 1)
  const rowOf = () => homeTopic.get()?.repositories[0].worktrees.find((w) => w.branch === 'feat-w')
  await until(() => rowOf() !== undefined, true, 5000)
  const workerPath = `${W.repo}-feat-w`
  check("the home topic has the worker's row", [rowOf()?.id, rowOf()?.server?.id, rowOf()?.path], [created.worktreeId, workerId, workerPath])
  check("the folder is beside the worker's clone, not home's", [existsSync(workerPath), existsSync(`${H.repo}-feat-w`)], [true, false])
  const wtRef = { projectId, worktreeId: created.worktreeId }

  // ---- 7. The branch is taken -------------------------------------------------
  check('the same branch on home is CONFLICT', await outcome(home.sdk.request('worktree.create', { projectId, repoId, branch: 'feat-w', createBranch: false, server: 'home' })), { code: 'CONFLICT' })

  // ---- 8. A session and its pty through home -------------------------------------
  const started = await home.sdk.request('session.start', { ...wtRef, cols: 80, rows: 24, title: 'on the worker' })
  check('session.start through home: a w<n>: pty id', /^w\d+:/.test(started.ptyId), true)
  const sessionOf = () => rowOf()?.sessions.find((s) => s.id === started.sessionId)
  check("home's topic shows the session with that pty id", await until(() => sessionOf()?.ptyId, started.ptyId, 5000), started.ptyId)
  // The agent has printed its banner before the attach (it writes its pid first), so the replay holds it.
  check("the worker's agent is running", await until(() => agentCount(), 2, 5000), 2)
  await sleep(300)
  const attached = await home.sdk.request('pty.attach', { ptyId: started.ptyId })
  check('pty.attach answers the prefixed id', attached.ptyId, started.ptyId)
  check("the replay holds the agent's banner", await until(() => ptyText(home.events, started.ptyId, { replay: true }).includes(BANNER), true, 5000), true)
  await home.sdk.request('pty.write', { ptyId: started.ptyId, data: 'hello\r' })
  check('the echo arrives as pty.data on the prefixed id', await until(() => ptyText(home.events, started.ptyId).includes('ECHO:hello'), true, 5000), true)

  // A second client attaching the same pty through home gets its own replay; the first none.
  const second = await client(H, 'workers-smoke-2')
  const firstMark = home.events.length
  await second.sdk.request('pty.attach', { ptyId: started.ptyId })
  const secondReplay = await until(() => {
    const text = ptyText(second.events, started.ptyId, { replay: true })
    return text.includes(BANNER) && text.includes('ECHO:hello')
  }, true, 5000)
  check('a second client attaching through home gets its own replay (banner and echo)', secondReplay, true)
  await sleep(300)
  check('the first client gets no second replay', ptyText(home.events, started.ptyId, { replay: true, from: firstMark }), '')
  const liveMark = [home.events.length, second.events.length]
  await second.sdk.request('pty.write', { ptyId: started.ptyId, data: 'again\r' })
  check('live output reaches both clients', await until(() => [ptyText(home.events, started.ptyId, { from: liveMark[0] }).includes('ECHO:again'), ptyText(second.events, started.ptyId, { from: liveMark[1] }).includes('ECHO:again')], [true, true], 5000), [true, true])

  // ---- 9. Changes and review through home ---------------------------------------
  writeFileSync(join(workerPath, 'worker-file.txt'), 'from the worker\n')
  const changes = await home.sdk.request('worktree.changes', { ...wtRef, source: { kind: 'uncommitted' } })
  check('worktree.changes through home lists the file', changes.files.map((f) => f.path).includes('worker-file.txt'), true)
  const review = await outcome(home.sdk.request('review.add', { ...wtRef, source: { kind: 'uncommitted' }, path: 'worker-file.txt', side: 'new', line: 1, lineText: 'from the worker', body: 'looks fine' }))
  check('review.add through home succeeds', review, 'ok')
  check("the row's review has one comment in home's topic", await until(() => rowOf()?.review?.comments.length ?? 0, 1, 5000), 1)

  // ---- 10. A method not routed ------------------------------------------------
  // 2c-2b forwards the stack methods; worktree.discard still isn't (a path that isn't there, should it ever be)
  check('worktree.discard on a worker row is BAD_REQUEST, reason worker', await outcome(home.sdk.request('worktree.discard', { ...wtRef, paths: ['not-there.txt'] })), { code: 'BAD_REQUEST', reason: 'worker' })

  // ---- 10b. The worker's agents use home's MCP (2a) ----------------------------------
  // Endpoints and tokens from the Claude config files each server writes in its own data dir.
  const homeMcp = mcpAccess(H, projectId)
  const workerMcp = mcpAccess(W)
  check("both servers wrote a Claude MCP file (the worker's for its one hidden project)", [homeMcp !== null, workerMcp !== null && workerMcp.projectId !== projectId], [true, true])
  const homeInit = await mcp(homeMcp, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'workers-smoke', version: '1' } })
  const workerInit = await mcp(workerMcp, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'workers-smoke', version: '1' } })
  check("the worker's initialize answers home's instructions", [workerInit.instructions === homeInit.instructions, String(workerInit.instructions).includes('every tool acts on this project only')], [true, true])
  const toolNames = (r) => (r.tools ?? []).map((t) => t.name)
  const homeTools = toolNames(await mcp(homeMcp, 'tools/list'))
  const workerTools = toolNames(await mcp(workerMcp, 'tools/list'))
  // Machine-local tools (sim_*, the stack tools) act on home's machine: home leaves them out of the worker's list.
  const machineLocal = (n) => n.startsWith('sim_') || ['get_stack', 'start_stack', 'stop_stack', 'read_stack_log'].includes(n)
  check("the worker's tools/list has list_tasks and create_worktree, and is home's by names less the machine-local ones", [workerTools.includes('list_tasks'), workerTools.includes('create_worktree'), JSON.stringify(workerTools) === JSON.stringify(homeTools.filter((n) => !machineLocal(n)))], [true, true, true])
  const listed = await callTool(workerMcp, 'list_worktrees')
  const worktreePaths = (r) => (r.isError ? [] : JSON.parse(r.text).map((w) => w.path))
  const listedPaths = worktreePaths(listed)
  const homeListedPaths = worktreePaths(await callTool(homeMcp, 'list_worktrees'))
  // 2a: home's own rows (its main checkout); worker rows join list_worktrees in 2b.
  check("list_worktrees on the worker lists home's worktrees (home's main checkout), as home's own MCP does, not the hidden project's", [listed.isError, listedPaths.includes(H.repo), listedPaths.includes(W.repo), JSON.stringify(listedPaths) === JSON.stringify(homeListedPaths)], [false, true, false, true])
  const current = await callTool(workerMcp, 'get_current_session', { terminalId: started.sessionId })
  const currentJson = current.isError ? {} : JSON.parse(current.text)
  check('get_current_session on the worker session: that session, server named the worker', [current.isError, currentJson.terminalId, currentJson.server?.id, currentJson.server?.name], [false, started.sessionId, workerId, W.label])
  check("start_stack is home's but not offered to the worker's agents", [homeTools.includes('start_stack'), workerTools.includes('start_stack')], [true, false])
  const forbidden = await callTool(workerMcp, 'get_current_session', { terminalId: mainSession.sessionId })
  check("get_current_session with a home session's id from the worker is FORBIDDEN", [forbidden.isError, forbidden.text.includes("one of the home server's own sessions")], [true, true])
  // A tool whose terminalId is its target acts on home's sessions as home's own agents do.
  const readHome = await until(async () => {
    const r = await callTool(workerMcp, 'read_terminal', { terminalId: mainSession.sessionId })
    return [r.isError, !r.isError && JSON.parse(r.text).output.includes(BANNER)]
  }, [false, true], 5000)
  check("read_terminal on home's session from the worker reads it (its banner)", readHome, [false, true])
  const workerSaved = () => {
    const file = join(W.data, 'projects', `${workerMcp.projectId}.json`)
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).project.workerOf?.bridged === true : false
  }
  check("the worker's hidden project is saved with workerOf.bridged (a restart waits for home's tools)", await until(workerSaved, true, 5000), true)

  // Home goes away: the worker's bridge answers at once; home back: the link rebinds within 30 s.
  await stopDaemon(H)
  const listTasks = async () => {
    const access = mcpAccess(W)
    return access ? callTool(access, 'list_tasks') : { isError: true, text: 'no MCP file' }
  }
  const homeDown = await until(async () => {
    const r = await listTasks()
    return r.isError && r.text.includes('home server is not connected')
  }, true, 5000)
  check('home stopped: list_tasks on the worker answers "home server is not connected" within 5 s', homeDown, true)
  await startDaemon(H)
  check('home restarted: list_tasks on the worker works again within 30 s', await until(async () => (await listTasks()).isError, false, 30_000), false)
  home.sdk.reconnect()
  second.sdk.reconnect()
  check('home restarted: workerStatus connected again', await until(() => statusOf()?.state, 'connected', 20_000), 'connected')
  check("home restarted: the worker's row and session are back", await until(() => [rowOf()?.serverOffline ?? false, sessionOf()?.ptyId], [false, started.ptyId], 10_000), [false, started.ptyId])

  // ---- 11. The worker goes away and comes back ----------------------------------
  await stopDaemon(W)
  check('worker stopped: the row is serverOffline, workerStatus offline', await until(() => [rowOf()?.serverOffline ?? false, statusOf()?.state], [true, 'offline']), [true, 'offline'])
  check('an offline session is published without ptyId', 'ptyId' in (sessionOf() ?? { ptyId: 'missing' }), false)
  check('worktree.dirty on an offline row is NOT_CONNECTED', await outcome(home.sdk.request('worktree.dirty', wtRef)), { code: 'NOT_CONNECTED' })
  check('pty.write for an offline pty is NOT_CONNECTED', await outcome(home.sdk.request('pty.write', { ptyId: started.ptyId, data: 'x' })), { code: 'NOT_CONNECTED' })
  check('pty.detach of an offline pty answers', [await outcome(home.sdk.request('pty.detach', { ptyId: started.ptyId })), await outcome(second.sdk.request('pty.detach', { ptyId: started.ptyId }))], ['ok', 'ok'])
  await startDaemon(W)
  check('worker restarted: connected again within 20 s', await until(() => statusOf()?.state, 'connected', 20_000), 'connected')
  check('the row is back without serverOffline', await until(() => [rowOf()?.id, rowOf()?.serverOffline ?? false], [created.worktreeId, false], 5000), [created.worktreeId, false])
  worker.sdk.close()
  worker = await client(W, 'workers-smoke')
  check("the worker's project.list is still []", await worker.sdk.request('project.list', {}), [])

  // ---- 12. Close and remove through home -------------------------------------------
  check('session.close through home', await outcome(home.sdk.request('session.close', { projectId, sessionId: started.sessionId })), 'ok')
  check('worktree.remove (force) through home', await outcome(home.sdk.request('worktree.remove', { ...wtRef, force: true })), 'ok')
  check("the row is gone from home's topic and the folder from disk", await until(() => [rowOf() === undefined, existsSync(workerPath)], [true, false], 5000), [true, false])

  // ---- 13. Detach ---------------------------------------------------------------
  await home.sdk.request('project.detachWorker', { projectId, workerId })
  check('detachWorker: workers and workerStatus absent', await until(() => ['workers' in homeTopic.get(), 'workerStatus' in homeTopic.get()], [false, false], 5000), [false, false])

  await home.sdk.request('session.close', { projectId, sessionId: mainSession.sessionId })
  exitCode = 0
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
