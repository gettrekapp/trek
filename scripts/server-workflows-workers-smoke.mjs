// scripts/server-workflows-workers-smoke.mjs — 2c-1: a workflow run on a worker worktree, two servers, node only.
//
// Run: npm run smoke:server-workflows-workers   (builds the server, then runs this script)
//
// Home (labels linux) and a worker (macos, xcode:27.2) on loopback, each with its own HOME, config, data dir and clone
// of one bare origin, a fake agent (a sh script) as Claude. A Run by hand workflow:
//   Create worktree (Needs labels xcode) → Start agent (wait) → Send prompt (wait) → Request decision → Close sessions
//   → Run command (fails: on a worker) → End
// checks the worktree lands on the worker, the agent runs there, its finding and decision reach home's run, the answer
// resumes it, the sessions close on the worker and Run command fails with its message. Then the offline path: a run
// waiting on a worker session, the worker stopped (the step says offline, the run still waits), the worker started
// again (its session gone): the wait resolves as exited. Last, MCP create_worktree with server by name.
//
// Prints SERVER WORKFLOWS WORKERS SMOKE PASS (n checks) or SERVER WORKFLOWS WORKERS SMOKE FAIL and exits 0 or 1.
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

const WATCHDOG_MS = 240_000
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

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-workers-smoke-')))
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (...args) => execFileSync('git', ['-c', 'user.name=c', '-c', 'user.email=c@c', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8', env: gitEnv })

const fakeAgent = join(work, 'fake-agent.sh')
const agentPids = join(work, 'agent-pids')
// As Claude does while it works: "esc to interrupt" on start and after each line typed, so a session settles as done
// (a workflow's Wait), then idles. 2c-1: a prompt starting "busy:" (an argument or the first typed line) keeps it working
// until it is killed
writeFileSync(
  fakeAgent,
  `#!/bin/sh
echo $$ >> '${agentPids}'
echo "FAKE_AGENT"
busy() { while :; do echo "esc to interrupt"; sleep 0.5; done; }
case "$*" in *busy:*) busy ;; esac
echo "esc to interrupt"
while IFS= read -r line; do
  case "$line" in busy:*) busy ;; esac
  echo "esc to interrupt"
done
exec sleep 300
`,
  { mode: 0o755 }
)
const isOurAgent = (command) => command === 'sleep 300' || command === `/bin/sh ${fakeAgent}` || command.startsWith(`/bin/sh ${fakeAgent} `)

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
H.labels = 'linux'
W.labels = 'macos,xcode,xcode:27.2'
git('init', '-q', '-b', 'main', H.repo)
writeFileSync(join(H.repo, 'README'), 'one\n')
git('-C', H.repo, 'add', '.')
git('-C', H.repo, 'commit', '-q', '-m', 'init')
git('-C', H.repo, 'remote', 'add', 'origin', origin)
git('-C', H.repo, 'push', '-q', 'origin', 'main')
git('clone', '-q', origin, W.repo)
for (const s of [H, W]) {
  const tokenHash = createHash('sha256').update(s.token, 'utf8').digest('hex')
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
  const pids = existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').filter(Boolean).map(Number) : []
  for (const pid of pids) killIfOurs(pid, isOurAgent, 'a fake agent')
  for (const s of [H, W]) spawnSync('git', ['-C', s.repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  const pass = exitCode === 0 && failedChecks.length === 0
  console.log(pass
    ? `SERVER WORKFLOWS WORKERS SMOKE PASS (${checks.length} checks)`
    : `SERVER WORKFLOWS WORKERS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
  process.exit(pass ? 0 : 1)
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

/** A client connection. */
async function client(s, name) {
  const sdk = new ServerConnection({ url: `ws://127.0.0.1:${s.port}`, token: s.token, createSocket: globalSocketFactory, client: name })
  sdks.push(sdk)
  sdk.connect()
  await until(() => sdk.status, 'connected', 5000)
  await until(() => sdk.welcome !== null, true, 5000)
  return { sdk, mirror: new TopicMirror(sdk) }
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

/**
 * A project's loopback MCP endpoint and token, from the Claude config file its server writes for its
 * agents (`<data>/mcp/<projectId>.json`). `projectId` undefined: the one project with a Claude file there
 * (the worker's hidden project). Read fresh: a server start makes new ones.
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
  access === null
    ? Promise.resolve({ isError: true, text: 'no MCP file' })
    : mcp(access, 'tools/call', { name, arguments: args }).then(
        (r) => (r.rpcError ? { isError: true, text: String(r.rpcError.message) } : { isError: r.isError === true, text: r.content.map((c) => c.text ?? '').join('') }),
        (err) => ({ isError: true, text: `request failed: ${err.message}` })
      )

try {
  await startDaemon(H)
  const workerUrl = await startDaemon(W)
  const home = await client(H, 'wf-workers-smoke')
  const worker = await client(W, 'wf-workers-smoke')
  check('home has workerWorkflows and sessionRequestDecision', ['workerWorkflows', 'sessionRequestDecision'].map((c) => home.sdk.welcome.capabilities.includes(c)), [true, true])
  check('the worker has sessionRequestDecision', worker.sdk.welcome.capabilities.includes('sessionRequestDecision'), true)

  const { projectId } = await home.sdk.request('project.create', { name: 'Split', repositories: [{ path: H.repo }] })
  const homeTopic = follow(home, `project:${projectId}`)
  await until(() => homeTopic.get() !== null, true, 5000)
  const repoId = homeTopic.get().repositories[0].id
  const minted = await worker.sdk.request('server.mintWorkerToken', { homeServerId: home.sdk.welcome.serverId, homeName: 'Home' })
  const { workerId } = await home.sdk.request('project.attachWorker', { projectId, url: workerUrl, token: minted.token })
  const statusOf = () => homeTopic.get()?.workerStatus?.[workerId]
  check('attached: connected', await until(() => statusOf()?.state, 'connected'), 'connected')
  check("the worker's labels reach home", await until(() => statusOf()?.labels?.detected?.includes('xcode') ?? false, true, 5000), true)
  // Home writes a project's MCP file for its agents when one first starts: a session on home's main checkout, closed again
  const homeMain = homeTopic.get().repositories[0].worktrees.find((w) => w.isMain)
  const homeSession = await home.sdk.request('session.start', { projectId, worktreeId: homeMain.id, cols: 80, rows: 24, title: 'home agent' })
  check("home wrote the project's MCP file", await until(() => mcpAccess(H, projectId) !== null, true, 5000), true)
  await home.sdk.request('session.close', { projectId, sessionId: homeSession.sessionId })

  const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
  const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
  const chain = (nodes) => nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id))
  const save = async (name, nodes, edges = chain(nodes)) => {
    const saved = await home.sdk.request('workflow.save', { projectId, workflow: { name, enabled: true, inputs: [], settings: { concurrency: 'parallel' }, nodes, edges } })
    check(`"${name}" saves with no problems`, saved.problems, [])
    return saved.id
  }
  const runOf = async (runId) => (await home.sdk.request('workflowRun.get', { projectId, runId })).run
  const stepOf = async (runId, nodeId) => (await runOf(runId)).steps.findLast((s) => s.nodeId === nodeId)
  const rowOf = (branch) => homeTopic.get()?.repositories[0].worktrees.find((w) => w.branch === branch)
  const sessionOn = (branch, sessionId) => rowOf(branch)?.sessions.find((s) => s.id === sessionId)

  // ---- 1. Create worktree with Needs labels xcode → on the worker ------------------
  const ship = await save('Ship on mac', [
    node('t', 'trigger.manual', { allowNoWorktree: true }),
    node('mk', 'action.createWorktree', { repositoryId: repoId, branch: 'wf/mac', requires: ['xcode'] }),
    node('ag', 'action.startAgent', { prompt: 'build it', wait: true, timeoutMinutes: 2 }),
    node('sp', 'action.sendPrompt', { from: 'ag', prompt: 'and test it', wait: true, timeoutMinutes: 2 }),
    node('ask', 'decide.request', { question: 'Ship it?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }),
    node('close', 'action.closeSessions', { from: ['ag'] }),
    node('sh', 'action.shell', { command: 'echo hi' }),
    node('end', 'logic.end')
  ], [
    // Request decision's ports are its option keys: yes goes on to Close sessions, no ends the run
    edge('t', 'next', 'mk'), edge('mk', 'next', 'ag'), edge('ag', 'next', 'sp'), edge('sp', 'next', 'ask'),
    edge('ask', 'yes', 'close'), edge('ask', 'no', 'end'), edge('close', 'next', 'sh'), edge('sh', 'next', 'end')
  ])
  const { runId } = await home.sdk.request('workflow.run', { projectId, workflowId: ship, inputs: {} })
  check('Create worktree: the row is on the worker', await until(() => rowOf('wf/mac')?.server?.id, workerId, 60_000), workerId)
  check("Create worktree: its folder is beside the worker's clone", rowOf('wf/mac').path.startsWith(join(W.home, 'repos')), true)
  check('Create worktree: outputs.server is the worker, used is new', await until(async () => { const s = await stepOf(runId, 'mk'); return [s?.outputs?.server, s?.inputs?.used] }, [workerId, 'new'], 10_000), [workerId, 'new'])

  // ---- 2. Start agent on the worker; the run goes on to Request decision --------------
  const sessionId = await until(async () => typeof (await stepOf(runId, 'ag'))?.sessionId === 'string', true, 20_000) ? (await stepOf(runId, 'ag')).sessionId : null
  check('Start agent: a session id', typeof sessionId, 'string')
  check('Start agent: the step names the worker', (await stepOf(runId, 'ag')).server, { id: workerId, name: W.label })
  check('the agent session is on the worker row', await until(() => sessionOn('wf/mac', sessionId) !== undefined, true, 10_000), true)
  check('run.workerSessions has the session', (await runOf(runId)).workerSessions?.[sessionId], { nodeId: 'ag', workerId, name: W.label })
  check('the run waits on Request decision (the agent settled as done twice on the worker)', await until(async () => (await runOf(runId)).wait?.kind, 'decision', 60_000), 'decision')
  check('Start agent and Send prompt ended done', [(await stepOf(runId, 'ag')).outputs?.status, (await stepOf(runId, 'sp')).outputs?.status], ['done', 'done'])

  // ---- 3. The agent's finding and decision reach home ----------------------------
  // The agent's MCP is the worker's (its hidden project's file); home's tools come through the 2a bridge
  const access = mcpAccess(W)
  check("the worker wrote its hidden project's MCP file", access !== null, true)
  const finding = await callTool(access, 'report_finding', { terminalId: sessionId, severity: 'important', title: 'Flaky test' })
  check("report_finding from the worker session: recorded on home's run", [finding.isError ? finding.text : false, (await runOf(runId)).findings?.[0]?.title], [false, 'Flaky test'])
  const asked = await callTool(access, 'request_decision', { terminalId: sessionId, question: 'Which build?' })
  check('request_decision from the worker session: set on the worker, seen by home', [asked.isError, await until(() => sessionOn('wf/mac', sessionId)?.decision?.question, 'Which build?', 10_000)], [false, 'Which build?'])
  await home.sdk.request('session.dismissDecision', { projectId, sessionId })
  check('session.dismissDecision through home clears it', await until(() => sessionOn('wf/mac', sessionId)?.decision ?? null, null, 10_000), null)

  // ---- 4. Request decision → answer → Close sessions → Run command fails --------------
  const waiting = await runOf(runId)
  const askIndex = waiting.steps.findLastIndex((s) => s.status === 'waiting')
  await home.sdk.request('workflowRun.answer', { projectId, runId, nodeId: 'ask', step: askIndex, key: 'yes' })
  check('the run fails at Run command', await until(async () => (await runOf(runId)).status, 'failed', 30_000), 'failed')
  check("Run command's message names the worker", (await stepOf(runId, 'sh'))?.error, `Run command isn't available on worker servers yet (${W.label})`)
  check('Close sessions closed one session', (await stepOf(runId, 'close'))?.outputs?.closed, 1)
  check('Close sessions closed the agent on the worker', await until(() => sessionOn('wf/mac', sessionId) !== undefined, false, 10_000), false)

  // ---- 5. Offline and reconnect --------------------------------------------------
  // A "busy:" prompt keeps the fake agent working (it prints "esc to interrupt" every 500 ms), so the wait is still open
  // when the worker stops; the stop ends the agent, and after the worker's restart its session is exited or gone
  const longJob = await save('Long job', [node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'busy: long job', wait: true, timeoutMinutes: 5 }), node('end', 'logic.end')])
  const { runId: r2 } = await home.sdk.request('workflow.run', { projectId, workflowId: longJob, worktreeId: rowOf('wf/mac').id, inputs: {} })
  const s2 = await until(async () => typeof (await stepOf(r2, 'ag'))?.sessionId === 'string', true, 20_000) ? (await stepOf(r2, 'ag')).sessionId : null
  check('the long job runs on the worker and waits', await until(async () => [(await runOf(r2)).status, sessionOn('wf/mac', s2)?.status], ['waiting', 'working'], 15_000), ['waiting', 'working'])
  await stopDaemon(W)
  check('worker stopped: the row is serverOffline', await until(() => rowOf('wf/mac')?.serverOffline ?? false, true), true)
  const offlineRun = await until(async () => { const r = await runOf(r2); return [r.status, r.steps.at(-1).offline ?? false] }, ['waiting', true], 10_000)
  check('worker stopped: the run still waits; its step says offline', offlineRun, ['waiting', true])
  const described = await callTool(mcpAccess(H, projectId), 'get_workflow_run', { runId: r2 })
  check('get_workflow_run says offline too', described.isError ? described.text : JSON.parse(described.text).steps.at(-1).offline, true)
  await startDaemon(W)
  check('worker back: connected', await until(() => statusOf()?.state, 'connected', 20_000), 'connected')
  check('worker back: its stopped session is gone or exited, and the wait resolves', await until(async () => (await runOf(r2)).status, 'succeeded', 20_000), 'succeeded')
  const st = await stepOf(r2, 'ag')
  check("the step's status is exited, offline cleared", [st.outputs?.status, st.offline ?? false, st.sessionId === s2], ['exited', false, true])

  // ---- 6. MCP create_worktree with server by name ----------------------------------
  const homeMcp = mcpAccess(H, projectId)
  const made = await callTool(homeMcp, 'create_worktree', { branch: 'mcp/mac', server: 'worker' })
  check('create_worktree server: "worker" (any case) lands on the worker', [made.isError, await until(() => rowOf('mcp/mac')?.server?.id, workerId, 30_000)], [false, workerId])
  const none = await callTool(homeMcp, 'create_worktree', { branch: 'mcp/x', server: 'pc' })
  check('create_worktree server: an unknown name is NOT_FOUND', [none.isError, none.text.includes('no server named pc')], [true, true])
  exitCode = 0
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
