// scripts/server-workflows-workers-smoke.mjs — 2c-1: a workflow run on a worker worktree, two servers, node only.
//
// Run: npm run smoke:server-workflows-workers   (builds the server, then runs this script)
//
// Home (labels linux) and a worker (macos, xcode:27.2) on loopback, each with its own HOME, config, data dir and clone
// of one bare origin, a fake agent (a sh script) as Claude. A Run by hand workflow:
//   Create worktree (Needs labels xcode) → Start agent (wait) → Send prompt (wait) → Request decision → Close sessions
//   → Run command → End
// checks the worktree lands on the worker, the agent runs there, its finding and decision reach home's run, the answer
// resumes it, the sessions close on the worker and Run command runs on the worker (its pwd, a TREK_WF value). 2c-2a:
// worktree.exec straight from a client (on the worker, or through home) is refused, a long Run command cancelled with
// its run (its process gone), Decide (agent) on the worker's worktree answered by the fake agent on home in a temp
// folder, and a pull request's worktree checked out on the worker from a ref home resolved. Then the offline path: a run
// waiting on a worker session, the worker stopped (the step says offline, the run still waits), the worker started
// again (its session gone): the wait resolves as exited. 2c-2a: a PR event (home's stub gh, signed in, polled every
// second) on the worker's row while the worker is offline is held, and starts its run when the worker is back. Then MCP
// create_worktree with server by name. 2c-2b: each server has a fake docker on its PATH, its own stack registry, and the
// repo a fake docker/stack/stack.sh; Start stack on worker rows with maxRunningStacks 1 per server (a run in the worker's
// line while home's slot is free), the run-end stop, Promote / Return and the automatic return on the worker's main
// checkout, worktree.primaryFree and stack.usageInternal refused for clients, and runs that end while the worker is
// stopped: the stop and the return are done when it is back.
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

const WATCHDOG_MS = 480_000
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
// 2c-2a: where the fake agent's Decide answer ran (`-p`: Claude's non-interactive mode, the prompt on stdin)
const decideCwd = join(work, 'decide-cwd')
// 2c-2a: the long Run command's pid
const longPid = join(work, 'long-pid')
// As Claude does while it works: "esc to interrupt" on start and after each line typed, so a session settles as done
// (a workflow's Wait), then idles. 2c-1: a prompt starting "busy:" (an argument or the first typed line) keeps it working
// until it is killed
writeFileSync(
  fakeAgent,
  `#!/bin/sh
case " $* " in *" -p "*) cat > /dev/null; pwd -P > '${decideCwd}'; printf '%s\\n' '{"type":"result","result":"{\\"answer\\":\\"yes\\",\\"confidence\\":0.9,\\"reason\\":\\"fake\\"}"}'; exit 0 ;; esac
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
  return { name, label, home, data, repo, token, configPath, port: 0, proc: null, labels: '', env: {} }
}
const H = serverFiles('home', 'Home')
const W = serverFiles('worker', 'Worker')
// Server labels (L): fixed detected labels per server (TREK_SERVER_TEST_LABELS), not this machine's probes.
H.labels = 'linux'
W.labels = 'macos,xcode,xcode:27.2'
// 2c-2a: home's gh is a signed-in stub (the worker keeps smokeGh's signed-out one): `auth` succeeds, `api graphql` answers
// with gh-pr.json (PR #12 on acme/app), every call logged. PRs are polled every second
const ghStub = join(work, 'gh')
const prJson = join(work, 'gh-pr.json')
const ghCalls = join(work, 'gh-calls')
writeFileSync(ghStub, `#!/bin/sh
echo "$*" >> '${ghCalls}'
case "$1" in auth) exit 0 ;; api) cat '${prJson}'; exit 0 ;; esac
exit 1
`, { mode: 0o755 })
/** PR #12's answer to the watch's query: open, its one check `lint` in progress or failed */
const pr12 = (lint) => {
  const check = lint === 'failed' ? { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' } : { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' }
  const pullRequest = { number: 12, state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'aaa', author: { login: 'me' }, reviews: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check] } } } }] } }
  writeFileSync(prJson, JSON.stringify({ data: { viewer: { login: 'agent' }, repository: { pullRequest } } }))
}
pr12('running')
const prPolls = () => (existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8').split('\n').filter((l) => l.startsWith('api graphql')).length : 0)
H.env = { ...H.env, TREK_SERVER_GH: ghStub, TREK_SERVER_PR_POLL_MS: '1000' }
// 2c-2b: a fake docker per server (first on its PATH): `ps -q --filter label=…=trek-<slug>` lists one container while
// <its docker state>/trek-<slug> exists. stack.sh (committed below) writes that file and the registry entry on `up`.
// Nothing runs a real docker
for (const s of [H, W]) {
  s.bin = join(work, `${s.name}-bin`)
  s.dockerState = join(work, `${s.name}-docker`)
  s.registry = join(work, `${s.name}-stacks`)
  for (const d of [s.bin, s.dockerState, s.registry]) mkdirSync(d, { recursive: true })
  writeFileSync(join(s.bin, 'docker'), `#!/bin/sh
if [ "$1" = ps ]; then
  for a in "$@"; do case "$a" in label=*) name="\${a##*=}" ;; esac; done
  [ -n "$name" ] && [ -f '${s.dockerState}'/"$name" ] && echo c1
fi
exit 0
`, { mode: 0o755 })
  s.env = { ...s.env, PATH: `${s.bin}:${process.env.PATH}`, TREK_STACK_REGISTRY: s.registry, TREK_SMOKE_DOCKER_STATE: s.dockerState }
}
git('init', '-q', '-b', 'main', H.repo)
writeFileSync(join(H.repo, 'README'), 'one\n')
// 2c-2b: stack.sh on main, so both clones and every worktree have it. The stack service runs it with bash, the worktree
// as its cwd and the server's env: up registers the worktree on port 4100 and "starts" a container (the fake docker's
// state file); down and destroy remove it
mkdirSync(join(H.repo, 'docker', 'stack'), { recursive: true })
writeFileSync(join(H.repo, 'docker', 'stack', 'stack.sh'), `#!/bin/sh
# pwd -P: the stack service compares the registry's path with the worktree's physical path (/private/var on macOS)
ws="$(pwd -P)"
name="trek-$(basename "$ws")"
case "$1" in
  up) printf 'path=%s\\nport=4100\\n' "$ws" > "$TREK_STACK_REGISTRY/$name"; touch "$TREK_SMOKE_DOCKER_STATE/$name"; echo up ;;
  down|destroy) rm -f "$TREK_SMOKE_DOCKER_STATE/$name"; echo down ;;
esac
exit 0
`, { mode: 0o755 })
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
      env: { ...gitEnv, ...homeEnv(s.home), XDG_STATE_HOME: join(s.home, '.local', 'state'), SHELL: '/bin/sh', TREK_SERVER_TEST_LABELS: s.labels, ...s.env },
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
  check('2c-2a: the worker has worktreeExec and prRefCreate', ['worktreeExec', 'prRefCreate'].map((c) => worker.sdk.welcome.capabilities.includes(c)), [true, true])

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
  // 2c-2b: the worker's main checkout is a row too
  const homeMain = homeTopic.get().repositories[0].worktrees.find((w) => w.isMain && !w.server)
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
    node('sh', 'action.shell', { command: 'pwd -P; echo {{ worktree.branch }}' }),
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

  // ---- 4. Request decision → answer → Close sessions → Run command on the worker -----------
  const waiting = await runOf(runId)
  const askIndex = waiting.steps.findLastIndex((s) => s.status === 'waiting')
  await home.sdk.request('workflowRun.answer', { projectId, runId, nodeId: 'ask', step: askIndex, key: 'yes' })
  check('the run succeeds', await until(async () => (await runOf(runId)).status, 'succeeded', 30_000), 'succeeded')
  const shStep = await stepOf(runId, 'sh')
  check("Run command ran in the worker's worktree, with the branch as a TREK_WF value", [shStep?.outputs?.exitCode, shStep?.outputs?.stdout], [0, `${rowOf('wf/mac').path}\nwf/mac\n`])
  check('Run command: the step names the worker', shStep?.server, { id: workerId, name: W.label })
  check('Close sessions closed one session', (await stepOf(runId, 'close'))?.outputs?.closed, 1)
  check('Close sessions closed the agent on the worker', await until(() => sessionOn('wf/mac', sessionId) !== undefined, false, 10_000), false)

  // ---- 4b. 2c-2a: worktree.exec from a client is refused; a long Run command cancelled with its run; Decide (agent) ----
  const errCode = (p) => p.then(() => 'ok', (err) => err?.code ?? String(err))
  const execCall = { worktreeId: rowOf('wf/mac').id, command: 'echo sneaky', env: {}, timeoutMs: 10_000, callId: 'smoke' }
  const direct = await worker.sdk.request('worktree.exec', { projectId: mcpAccess(W).projectId, ...execCall }).then(() => ['ok', ''], (err) => [err?.code, String(err?.message)])
  check("worktree.exec from a client on the worker (the server's own token) is UNAUTHORIZED", [direct[0], direct[1].includes('only the home server this worker is attached to')], ['UNAUTHORIZED', true])
  check('worktree.exec from a client through home is UNAUTHORIZED', await errCode(home.sdk.request('worktree.exec', { projectId, ...execCall })), 'UNAUTHORIZED')
  check('worktree.execCancel from a client through home is UNAUTHORIZED', await errCode(home.sdk.request('worktree.execCancel', { projectId, worktreeId: execCall.worktreeId, callId: 'smoke' })), 'UNAUTHORIZED')

  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  const longCmd = await save('Long command', [node('t', 'trigger.manual'), node('sh', 'action.shell', { command: `echo $$ > '${longPid}'; exec sleep 30`, timeoutMinutes: 2 }), node('end', 'logic.end')])
  const { runId: r3 } = await home.sdk.request('workflow.run', { projectId, workflowId: longCmd, worktreeId: rowOf('wf/mac').id, inputs: {} })
  check('the long command started on the worker', await until(() => existsSync(longPid) && readFileSync(longPid, 'utf8').trim() !== '', true, 15_000), true)
  const pid = Number(readFileSync(longPid, 'utf8').trim())
  await home.sdk.request('workflowRun.cancel', { projectId, runId: r3 })
  check('cancelled: the run ends cancelled', await until(async () => (await runOf(r3)).status, 'cancelled', 15_000), 'cancelled')
  check("cancelled: the worker stopped the command's process", await until(() => alive(pid), false, 10_000), false)

  const decide = await save('Decide on mac', [
    node('t', 'trigger.manual'),
    node('d', 'decide.ask', { mode: 'choice', question: 'Ship {{ worktree.branch }}?', options: [{ key: 'yes', description: 'ship it' }, { key: 'no', description: 'hold it' }], provider: 'agent', threshold: 0.5, state: [] }),
    node('end', 'logic.end')
  ], [edge('t', 'next', 'd'), edge('d', 'yes', 'end'), edge('d', 'no', 'end')])
  const { runId: r4 } = await home.sdk.request('workflow.run', { projectId, workflowId: decide, worktreeId: rowOf('wf/mac').id, inputs: {} })
  check('Decide (agent) on a worker worktree succeeds', await until(async () => (await runOf(r4)).status, 'succeeded', 30_000), 'succeeded')
  const dStep = await stepOf(r4, 'd')
  check('Decide: the fake agent answered yes', [dStep?.port, dStep?.outputs?.answer, dStep?.outputs?.provider], ['yes', 'yes', 'agent'])
  const dir = existsSync(decideCwd) ? readFileSync(decideCwd, 'utf8').trim() : ''
  check("Decide ran on home in a temp folder (not the worker's path), removed after", [dir !== '', dir.startsWith(W.home), dir === rowOf('wf/mac').path, dir !== '' && existsSync(dir)], [true, false, false, false])

  // ---- 4c. 2c-2a: a pull request's worktree on the worker -------------------------
  // The GitHub provider is on by default; its ref for #7 is refs/pull/7/head, which this origin gets by a plain push
  const contrib = join(work, 'contrib')
  git('clone', '-q', origin, contrib)
  git('-C', contrib, 'checkout', '-q', '-b', 'contrib')
  writeFileSync(join(contrib, 'PR'), 'seven\n')
  git('-C', contrib, 'add', '.')
  git('-C', contrib, 'commit', '-q', '-m', 'pr 7')
  git('-C', contrib, 'push', '-q', 'origin', 'contrib:refs/pull/7/head')
  const prHead = git('-C', contrib, 'rev-parse', 'HEAD').trim()
  const made7 = await home.sdk.request('worktree.create', { projectId, repoId, branch: 'pr/7', createBranch: false, fromPr: 7, prUrl: 'https://github.com/acme/app/pull/7', server: workerId })
  check('a PR worktree with server: the worker answers', made7.server, workerId)
  check("the PR's row is on the worker", await until(() => rowOf('pr/7')?.server?.id, workerId, 20_000), workerId)
  check("the worker checked out the PR's head", git('-C', rowOf('pr/7').path, 'rev-parse', 'HEAD').trim(), prHead)
  check("a client's own fromPrRef is refused", await errCode(home.sdk.request('worktree.create', { projectId, repoId, branch: 'pr/8', createBranch: false, fromPrRef: { number: 8, ref: 'refs/pull/7/head' }, server: workerId })), 'BAD_REQUEST')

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

  // ---- 5b. 2c-2a: a PR event on the worker's row while the worker is offline: held, then started when it is back ----
  await home.sdk.request('branch.setPr', { projectId, repoId, branch: 'wf/mac', pr: 'https://github.com/acme/app/pull/12' })
  const prFlow = await save('PR failed on mac', [node('t', 'trigger.pr', { events: ['checksFailed'] }), node('end', 'logic.end')])
  const runsOfFlow = async (workflowId) => (await home.sdk.request('workflowRun.list', { projectId, workflowId })).runs
  const heldLines = async () =>
    (await home.sdk.request('history.list', { projectId, scope: 'feed', level: 3, types: ['workflow'] })).events.filter((e) => e.kind === 'workflow.held').map((e) => e.to?.text).reverse()
  // Two polls of the running PR: the watch's baseline is in before the worker stops
  const polled = prPolls()
  check("PR #12 on the worker's row is polled (checks running)", await until(() => prPolls() >= polled + 2, true, 15_000), true)
  await stopDaemon(W)
  check('worker stopped again: the row is serverOffline', await until(() => rowOf('wf/mac')?.serverOffline ?? false, true), true)
  pr12('failed')
  check('checks failed while the worker is offline: the event is held', await until(heldLines, ['PR event for wf/mac waiting for Worker'], 20_000), ['PR event for wf/mac waiting for Worker'])
  check('…and no run started', (await runsOfFlow(prFlow)).length, 0)
  await startDaemon(W)
  check('worker back: connected again', await until(() => statusOf()?.state, 'connected', 20_000), 'connected')
  check('worker back: the held event starts its run', await until(async () => (await runsOfFlow(prFlow)).length, 1, 20_000), 1)
  const prRun = await runOf((await runsOfFlow(prFlow))[0].id)
  check("…on the worker's row, by the PR event, which succeeds", [prRun.subject?.worktreeId, prRun.trigger?.kind, prRun.trigger?.event, await until(async () => (await runOf(prRun.id)).status, 'succeeded', 15_000)], [rowOf('wf/mac').id, 'pr', 'checksFailed', 'succeeded'])
  check('the history says waiting, then started', await until(heldLines, ['PR event for wf/mac waiting for Worker', 'PR event for wf/mac started'], 10_000), ['PR event for wf/mac waiting for Worker', 'PR event for wf/mac started'])

  // ---- 6. MCP create_worktree with server by name ----------------------------------
  const homeMcp = mcpAccess(H, projectId)
  const made = await callTool(homeMcp, 'create_worktree', { branch: 'mcp/mac', server: 'worker' })
  check('create_worktree server: "worker" (any case) lands on the worker', [made.isError, await until(() => rowOf('mcp/mac')?.server?.id, workerId, 30_000)], [false, workerId])
  const none = await callTool(homeMcp, 'create_worktree', { branch: 'mcp/x', server: 'pc' })
  check('create_worktree server: an unknown name is NOT_FOUND', [none.isError, none.text.includes('no server named pc')], [true, true])

  // ---- 7. 2c-2b: the worker's main checkout, its stacks and its promote -------------------
  check('2c-2b: the worker has workerStacks and workerPromote', ['workerStacks', 'workerPromote'].map((c) => worker.sdk.welcome.capabilities.includes(c)), [true, true])
  check("2c-2b: home's status says what the worker can do", await until(() => statusOf()?.capabilities ?? [], ['workerStacks', 'workerPromote'], 5000), ['workerStacks', 'workerPromote'])
  const workerMain = () => homeTopic.get()?.repositories[0].worktrees.find((w) => w.isMain && w.server?.id === workerId)
  const homeMainRow = () => homeTopic.get()?.repositories[0].worktrees.find((w) => w.isMain && !w.server)
  check("2c-2b: the worker's main checkout is a row, on the worker", [workerMain()?.path, workerMain()?.server?.name], [W.repo, 'Worker'])

  // Request decision's ports are its option keys: `ask` goes on by ok and ends by no; every other node goes on by next
  const flow = (nodes) => [
    ...nodes.slice(0, -1).map((n, i) => edge(n.id, n.kind === 'decide.request' ? 'ok' : 'next', nodes[i + 1].id)),
    ...nodes.filter((n) => n.kind === 'decide.request').map((n) => edge(n.id, 'no', nodes.at(-1).id))
  ]
  const ask = (question) => node('ask', 'decide.request', { question, options: [{ key: 'ok', label: 'OK' }, { key: 'no', label: 'No' }] })
  /** Answers a run's waiting Request decision `ask` (workflowRun.answer takes the waiting step's index) */
  const answer = async (id, key = 'ok') => {
    const r = await runOf(id)
    await home.sdk.request('workflowRun.answer', { projectId, runId: id, nodeId: 'ask', step: r.steps.findLastIndex((x) => x.status === 'waiting'), key })
  }
  const notesOf = async (id) => (await runOf(id)).notes ?? []
  const startOn = async (workflowId, worktreeId) => (await home.sdk.request('workflow.run', { projectId, workflowId, inputs: {}, worktreeId })).runId
  const stacksUp = () => [readdirSync(W.dockerState).length, readdirSync(H.dockerState).length]

  // Stacks: limit 1 per server. Run A holds a stack on wf/mac; run B on mcp/mac waits in the worker's line while run C on
  // home's main checkout starts at once; answering A stops its stack and B starts
  await home.sdk.request('project.updateSettings', { projectId, settings: { maxRunningStacks: 1 } })
  const holdNodes = [node('t', 'trigger.manual'), node('stack', 'action.startStack', { waitUntilRunning: true, runningTimeoutMinutes: 1 }), ask('Done?'), node('end', 'logic.end')]
  const holdStack = await save('Hold a stack', holdNodes, flow(holdNodes))
  const a = await startOn(holdStack, rowOf('wf/mac').id)
  check('Start stack on the worker: running, the run waits on its decision', await until(async () => (await runOf(a)).wait?.kind, 'decision', 30_000), 'decision')
  const aStack = await stepOf(a, 'stack')
  check("…its step says the worker and the URL is the worker's as reported", [aStack.server?.id, aStack.outputs?.state, aStack.outputs?.appUrl?.includes(':4100')], [workerId, 'running', true])
  check("…the stack runs on the worker's machine, not home's", stacksUp(), [1, 0])
  const status = await home.sdk.request('stack.status', { projectId, worktreeId: rowOf('wf/mac').id })
  check("stack.status through home is the worker's, URL untouched", [status.available, status.port], [true, 4100])
  check("stack.usage {server} counts the worker's stacks", await home.sdk.request('stack.usage', { projectId, server: workerId }), { running: 1, max: 1 })
  check("stack.usage (home) counts home's", await home.sdk.request('stack.usage', { projectId }), { running: 0, max: 1 })
  const b = await startOn(holdStack, rowOf('mcp/mac').id)
  check("run B waits in the worker's line", await until(async () => { const r = await runOf(b); return [r.wait?.kind, r.wait?.server] }, ['stackSlot', workerId], 15_000), ['stackSlot', workerId])
  const c = await startOn(holdStack, homeMainRow().id)
  check("run C on home starts at once: home's slot is free", await until(async () => (await runOf(c)).wait?.kind, 'decision', 30_000), 'decision')
  check('…its stack on home, B still in line', [stacksUp(), (await runOf(b)).wait?.kind], [[1, 1], 'stackSlot'])
  await answer(a)
  check('A ends and its stack stops on the worker', await until(() => notesOf(a), ['Stopped the dev stack of wf/mac'], 30_000), ['Stopped the dev stack of wf/mac'])
  check('B wakes and starts its stack', await until(async () => (await runOf(b)).wait?.kind, 'decision', 30_000), 'decision')
  check("…B's stack is on the worker", [(await stepOf(b, 'stack')).server?.id, stacksUp()], [workerId, [1, 1]])
  for (const id of [b, c]) await answer(id)
  check('every stack stopped at its run end', await until(stacksUp, [0, 0], 30_000), [0, 0])
  check('…each run says so', [await until(() => notesOf(b), ['Stopped the dev stack of mcp/mac'], 10_000), await until(() => notesOf(c), ['Stopped the dev stack of main'], 10_000)], [['Stopped the dev stack of mcp/mac'], ['Stopped the dev stack of main']])

  // Promote + Request decision + Return on the worker's main checkout
  const promoteNodes = [node('t', 'trigger.manual'), node('promote', 'action.promote'), ask('Return?'), node('back', 'action.returnFromPrimary'), node('end', 'logic.end')]
  const promoteFlow = await save('Promote on mac', promoteNodes, flow(promoteNodes))
  const p = await startOn(promoteFlow, rowOf('mcp/mac').id)
  check("Promote: mcp/mac is in the worker's main checkout", await until(() => workerMain()?.branch, 'mcp/mac', 30_000), 'mcp/mac')
  check("…the worker's clone is on mcp/mac", git('-C', W.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'mcp/mac')
  check("…the run holds the worker's main checkout; home's is untouched", [(await runOf(p)).primary?.server?.id, (await stepOf(p, 'promote'))?.server?.id, homeMainRow()?.branch], [workerId, workerId, 'main'])
  check('…the run waits on its decision', await until(async () => (await runOf(p)).wait?.kind, 'decision', 15_000), 'decision')
  await answer(p)
  check("Return: the worker's main checkout is back on main, the branch in a worktree on the worker", await until(async () => [(await runOf(p)).status, workerMain()?.branch, rowOf('mcp/mac')?.server?.id, rowOf('mcp/mac')?.isMain ?? false], ['succeeded', 'main', workerId, false], 30_000), ['succeeded', 'main', workerId, false])
  check("…the worker's clone is on main again", git('-C', W.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main')

  // Automatic return: a run that ends holding the worker's main checkout gives it back
  const autoNodes = [node('t', 'trigger.manual'), node('promote', 'action.promote'), node('end', 'logic.end')]
  const autoFlow = await save('Promote and end', autoNodes, flow(autoNodes))
  const q = await startOn(autoFlow, rowOf('mcp/mac').id)
  check("the run-end return gives the worker's main checkout back", await until(async () => [(await runOf(q)).status, workerMain()?.branch, (await notesOf(q)).some((n) => n.startsWith("Returned mcp/mac from Worker's main checkout"))], ['succeeded', 'main', true], 30_000), ['succeeded', 'main', true])
  check('…mcp/mac is a worktree on the worker again', [rowOf('mcp/mac')?.server?.id, rowOf('mcp/mac')?.isMain ?? false], [workerId, false])

  // The internal methods are home's own: refused for a client, through home and on the worker with its own token
  const refused = async (call) => call.then(() => 'ok', (e) => e?.code ?? String(e))
  // The worker's hidden project, from its MCP file as read in section 3
  const workerProjectId = access.projectId
  check('worktree.primaryFree from a client through home is UNAUTHORIZED', await refused(home.sdk.request('worktree.primaryFree', { projectId, repoId, server: workerId })), 'UNAUTHORIZED')
  check('stack.usageInternal from a client through home is UNAUTHORIZED', await refused(home.sdk.request('stack.usageInternal', { projectId, server: workerId })), 'UNAUTHORIZED')
  check("worktree.primaryFree on the worker with the worker's own token is UNAUTHORIZED", await refused(worker.sdk.request('worktree.primaryFree', { projectId: workerProjectId, repoId: 'app' })), 'UNAUTHORIZED')
  check("stack.usageInternal on the worker with the worker's own token is UNAUTHORIZED", await refused(worker.sdk.request('stack.usageInternal', { projectId: workerProjectId })), 'UNAUTHORIZED')

  // ---- 7b. 2c-2b: runs that end while the worker is stopped: the stop and the return wait for it ---------
  // D holds a stack on wf/mac, E holds the worker's main checkout (mcp/mac); both answered while the worker is down
  const heldNodes = [node('t', 'trigger.manual'), node('promote', 'action.promote'), ask('Done?'), node('end', 'logic.end')]
  const holdPrimary = await save('Hold the main checkout', heldNodes, flow(heldNodes))
  const d = await startOn(holdStack, rowOf('wf/mac').id)
  check('D: its stack runs on the worker', await until(async () => [(await runOf(d)).wait?.kind, stacksUp()], ['decision', [1, 0]], 30_000), ['decision', [1, 0]])
  const e = await startOn(holdPrimary, rowOf('mcp/mac').id)
  check("E: mcp/mac in the worker's main checkout", await until(async () => [(await runOf(e)).wait?.kind, workerMain()?.branch], ['decision', 'mcp/mac'], 30_000), ['decision', 'mcp/mac'])
  await stopDaemon(W)
  check('worker stopped: home sees it offline', await until(() => statusOf()?.state, 'offline', 10_000), 'offline')
  await answer(d)
  await answer(e)
  check('D ends; its stack is left running, with a note', await until(async () => [(await runOf(d)).status, await notesOf(d)], ['succeeded', ['Dev stack of wf/mac left running: Worker offline']], 15_000), ['succeeded', ['Dev stack of wf/mac left running: Worker offline']])
  check("E ends; mcp/mac is left in the worker's main checkout, with a note", await until(async () => [(await runOf(e)).status, await notesOf(e)], ['succeeded', ["mcp/mac left in Worker's main checkout: offline"]], 15_000), ['succeeded', ["mcp/mac left in Worker's main checkout: offline"]])
  check("…the worker's stack and clone are as they were", [stacksUp(), git('-C', W.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()], [[1, 0], 'mcp/mac'])
  await startDaemon(W)
  check('worker back: connected', await until(() => statusOf()?.state, 'connected', 20_000), 'connected')
  check("worker back: D's stack is stopped", await until(async () => [stacksUp(), (await notesOf(d)).at(-1)], [[0, 0], 'Stopped the dev stack of wf/mac (Worker is back)'], 30_000), [[0, 0], 'Stopped the dev stack of wf/mac (Worker is back)'])
  check("worker back: E's branch is returned", await until(async () => [workerMain()?.branch, ((await notesOf(e)).at(-1) ?? '').startsWith("Returned mcp/mac from Worker's main checkout to ")], ['main', true], 30_000), ['main', true])
  check('…mcp/mac is a worktree on the worker again, its clone on main', [rowOf('mcp/mac')?.server?.id, rowOf('mcp/mac')?.isMain ?? false, git('-C', W.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()], [workerId, false, 'main'])
  exitCode = 0
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
