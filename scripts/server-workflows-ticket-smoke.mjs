// scripts/server-workflows-ticket-smoke.mjs — the Ticket status changed trigger (W3c), end to end.
//
// Run: npm run smoke:server-workflows-ticket   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and:
//   - TREK_SERVER_LINEAR_URL pointed at a fake Linear GraphQL endpoint in this process: two teams (ENG with In Review,
//     OPS without), their workflow states in two pages, the issue ENG-7 (In Progress) whose state this script moves,
//     the plugin's batched issue look-up (aliased `issue(id: $iN)` fields, with each state's id; an unknown issue a
//     null alias with Linear's "Entity not found" error), the setStatus look-up and issueUpdate (applied before
//     its answer, as Linear does), and (W7c) the search `issues(filter: …)`, answered from a list this script changes;
//   - TREK_SERVER_TICKET_WATCH_MS=1000: the ticket watcher and (W7c) the search watch tick every second;
//   - smokeGh.mjs's not-signed-in gh, and a fake agent that is never started.
// No real Linear, gh, agent or network. The built app runs with a temp HOME and --user-data-dir, no Local server, and
// main's dialogs and notifications stubbed.
//
// Worktrees: feature-x and feature-y (both linked to ENG-7 at first), main (no ticket). Workflows, saved through the sdk:
//   - "On review" (To: In Review → Set note): no key → its problem says so, no Linear request; off → no poll; on → the
//     first polls are a baseline; ENG-7 to In Review → one run per linked worktree, trigger In Progress → In Review;
//   - "Moves on" (To: In Review → Set ticket status Done) and "When done" (To: Done → Set note): the second runs with
//     trigger.byWorkflow true (the first's change);
//   - "Ping" (To: In Review → Done) and "Pong" (To: Done → In Review): ten runs each, then the loop guard's problem;
//   - "Code review" (To: In Code Review): renaming In Review's state (same id) starts nothing; a later real change to it
//     does; a test event from the Run dialog; a test event on main is refused (no linked ticket);
//   - "Shown" (off; To: In Review, Done; From: In Progress): the card summary and the inspector's checkboxes;
//   - W7c, "Any ticket" (any ticket in In Review on Linear → Create worktree fix/{{ trigger.ticket.id }}), through the
//     protocol: the first searches are a baseline; ENG-40 entering starts one run with no worktree, the trigger's ticket
//     values and the key ticket:ENG-40; staying starts nothing; leaving and entering again starts another; a failed
//     search is "Ticket search failed: …" on the workflow until a good one; Azure DevOps (can't search) is an error on
//     save, a provider not on here a warning and a search failure; workflow.ticketSearchProviders lists Linear.
// Also checked: the capability and the window's feature, the palette's trigger, the run view's trigger line (with
// "(by a workflow)"), every Linear request carrying the key and being one the plugin makes, no page errors, no error
// dialogs, neither the token nor the Linear key in the renderer.
//
// Prints SERVER WORKFLOWS TICKET SMOKE PASS (n checks) or SERVER WORKFLOWS TICKET SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'
import { homeEnv } from './smokeShell.mjs'
import { writeFakeAgent, lingeringAgent, isFakeAgentCommand } from './fakeAgent.mjs'

// W7c's section 9 adds about 30 s (a dozen one-second searches, two runs) to the earlier sections' run
const WATCHDOG_MS = 360_000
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
const until = async (fn, expected, ms = 15_000) => {
  const deadline = Date.now() + ms
  let value = await fn()
  while (JSON.stringify(value) !== JSON.stringify(expected) && Date.now() < deadline) {
    await sleep(200)
    value = await fn()
  }
  return value
}
/** `keys` of `obj` in that order (absent ones as null), so checks don't depend on the server's key order */
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj?.[k] ?? null]))
const TICKET_KEYS = ['kind', 'by', 'test', 'from', 'to', 'byWorkflow']

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const token = randomBytes(16).toString('base64url')
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')
const LINEAR_KEY = `lin_api_${randomBytes(8).toString('hex')}`
const NO_KEY = 'Linear has no API key: add it in Settings → Plugins → Linear'
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-ticket-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

// ---- The fake Linear ---------------------------------------------------------
// Two teams' workflow states, served in two pages (ENG, then OPS); ENG has In Review, OPS hasn't. `name` is mutable:
// section 6 renames eng-review, keeping its id.
const STATES = [
  { id: 'eng-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0, team: 'ENG' },
  { id: 'eng-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1, team: 'ENG' },
  { id: 'eng-progress', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2, team: 'ENG' },
  { id: 'eng-review', name: 'In Review', type: 'started', color: '#5e6ad2', position: 3, team: 'ENG' },
  { id: 'eng-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4, team: 'ENG' },
  { id: 'eng-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5, team: 'ENG' },
  { id: 'ops-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0, team: 'OPS' },
  { id: 'ops-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1, team: 'OPS' },
  { id: 'ops-progress', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2, team: 'OPS' },
  { id: 'ops-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4, team: 'OPS' },
  { id: 'ops-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5, team: 'OPS' }
]
const ISSUES = [{ id: 'issue-eng-7', identifier: 'ENG-7', title: 'Ship the login fix', team: 'ENG', stateId: 'eng-progress' }]
const stateOf = (id) => STATES.find((s) => s.id === id)
/**
 * W7c: what the any-ticket trigger's search finds (its `issues(filter:)` query), as Linear's issue list would be. The
 * script adds and removes tickets here; `assignee: 'me'` marks one assigned to the key's user. Not linked to ISSUES.
 */
const SEARCH = [
  { identifier: 'ENG-30', title: 'Already in review', state: { name: 'In Review', type: 'started' } },
  { identifier: 'ENG-31', title: 'Not started', state: { name: 'Todo', type: 'unstarted' } }
]
const searchTicket = (identifier, title, stateName, type = 'started') => ({ identifier, title, url: `https://linear.app/smoke/issue/${identifier}`, state: { name: stateName, type } })
/** W7c: while true, a search answers Linear's rate-limit error (and no data) */
let searchFails = false
const eng7 = () => ISSUES[0]
const issueState = () => stateOf(eng7().stateId).name
/** This script moves ENG-7, as someone in Linear would */
const moveEng7 = (stateId) => {
  eng7().stateId = stateId
}
const stateNode = (s) => ({ id: s.id, name: s.name, type: s.type, color: s.color, position: s.position, team: { key: s.team } })
/** An aliased batch field, `<alias>: issue(id: $<variable>)` (the chips' look-up and the watcher's statusesOf) */
const BATCH_FIELD = /(\w+)\s*:\s*issue\(\s*id\s*:\s*\$(\w+)\s*\)/g
const linearRequests = []
const linearMutations = []
// Matches the Linear plugin's own queries (plugins/linear/server/linearService.ts) as scripts/linearPlugin.test.mjs's
// stubs answer them: issueUpdate, workflowStates, the setStatus look-up `issue(id: $id)`, viewer, and any query of
// aliased `issue(id: $var)` fields (the chips' fetchBatch and statusesOf, whichever builder makes it): each alias gets
// its variable's issue, with the state's id, name, type and color (a query reads what it asks for); W7c: the search,
// `issues(filter: $filter, …)`, answered from SEARCH.
const linear = createHttpServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.url !== '/graphql') return json(404, {})
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return json(400, { errors: [{ message: 'not JSON' }] })
    }
    const query = String(parsed.query ?? '')
    const v = parsed.variables ?? {}
    const fields = query.includes('issue(id: $id)') ? [] : [...query.matchAll(BATCH_FIELD)].map((m) => ({ alias: m[1], variable: m[2] }))
    const kind = /\bviewer\b/.test(query)
      ? 'viewer'
      : query.includes('issueUpdate')
        ? 'update'
        : query.includes('workflowStates')
          ? 'states'
          : query.includes('issue(id: $id)')
            ? 'issue'
            : query.includes('issues(')
              ? 'search'
              : fields.length > 0
                ? 'batch'
                : 'other'
    const ids = fields.map((f) => v[f.variable])
    linearRequests.push({ auth: req.headers.authorization, kind, ids, at: Date.now(), ...(kind === 'search' ? { filter: v.filter ?? null } : {}) })
    if (req.headers.authorization !== LINEAR_KEY) return json(401, {})
    if (kind === 'viewer') return json(200, { data: { viewer: { name: 'Smoke Tester' } } })
    if (kind === 'update') {
      // SET_STATE_MUTATION: { id: the issue's internal id (from the look-up), stateId }
      const issue = ISSUES.find((i) => i.id === v.id) ?? null
      const state = stateOf(v.stateId) ?? null
      linearMutations.push({ issue: issue?.identifier ?? null, stateId: state?.id ?? null })
      if (!issue || !state || state.team !== issue.team) return json(200, { data: { issueUpdate: { success: false, issue: null } } })
      // Applied, then answered, as Linear does: the server notes a workflow's write before making it, so a watcher read
      // landing between the change and the answer still reads byWorkflow
      issue.stateId = state.id
      return json(200, { data: { issueUpdate: { success: true, issue: { state: { name: state.name } } } } })
    }
    if (kind === 'states') {
      // STATES_QUERY: { first: 250, after }. Page 1 (after null): ENG's states; page 2 (after "page-2"): OPS's
      const second = v.after === 'page-2'
      const nodes = STATES.filter((s) => s.team === (second ? 'OPS' : 'ENG')).map(stateNode)
      return json(200, { data: { workflowStates: { nodes, pageInfo: { hasNextPage: !second, endCursor: second ? 'page-end' : 'page-2' } } } })
    }
    if (kind === 'issue') {
      // ISSUE_STATES_QUERY: { id: the identifier }. The issue, its state and its own team's states
      const issue = ISSUES.find((i) => i.identifier === v.id)
      if (!issue) return json(200, { data: { issue: null }, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      const states = STATES.filter((s) => s.team === issue.team).map((s) => ({ id: s.id, name: s.name }))
      return json(200, { data: { issue: { id: issue.id, state: { name: stateOf(issue.stateId).name }, team: { key: issue.team, states: { nodes: states } } } } })
    }
    if (kind === 'search') {
      // SEARCH_QUERY: { filter: { state: { name: { in } }, assignee?: { isMe: { eq: true } } }, first }
      if (searchFails) return json(200, { errors: [{ message: 'Rate limit exceeded' }] })
      const names = v.filter?.state?.name?.in ?? []
      const mine = v.filter?.assignee?.isMe?.eq === true
      const nodes = SEARCH.filter((t) => names.includes(t.state.name) && (!mine || t.assignee === 'me'))
        .slice(0, v.first ?? 50)
        .map((t) => ({ identifier: t.identifier, title: t.title ?? '', url: t.url ?? `https://linear.app/smoke/issue/${t.identifier}`, state: { name: t.state.name, type: t.state.type } }))
      return json(200, { data: { issues: { nodes } } })
    }
    if (kind === 'batch') {
      // As Linear answers: every alias present; an unknown issue is a null alias with an "Entity not found" error on
      // its path (statusesOf reads any other error, or an alias left out, as Linear failing)
      const out = {}
      const errors = []
      for (const { alias, variable } of fields) {
        const issue = ISSUES.find((i) => i.identifier === v[variable])
        const state = issue ? stateOf(issue.stateId) : null
        out[alias] = issue
          ? { id: issue.id, identifier: issue.identifier, title: issue.title, url: `https://linear.app/smoke/issue/${issue.identifier}`, state: { id: state.id, name: state.name, type: state.type, color: state.color } }
          : null
        if (!issue) errors.push({ message: 'Entity not found: Issue - Could not find referenced Issue.', path: [alias] })
      }
      return json(200, errors.length > 0 ? { data: out, errors } : { data: out })
    }
    return json(400, { errors: [{ message: 'the fake Linear does not know this query' }] })
  })
})
await new Promise((r) => linear.listen(0, '127.0.0.1', r))
const linearUrl = `http://127.0.0.1:${linear.address().port}/graphql`
/** The watcher's polls of ENG-7 (before the app opens, nothing else asks Linear for ENG-7 in a batch) */
const polls = () => linearRequests.filter((r) => r.kind === 'batch' && r.ids.includes('ENG-7')).length
/** `n` more polls, each started after the one before it had its answer (ticks never overlap) */
const morePolls = async (n) => {
  const from = polls()
  return (await until(() => polls() >= from + n, true, 20_000)) ? n : `fewer than ${n}`
}
/** W7c: the search watch's searches, and `n` more of them (a tick's search starts after the last tick ended) */
const searches = () => linearRequests.filter((r) => r.kind === 'search').length
const moreSearches = async (n) => {
  const from = searches()
  return (await until(() => searches() >= from + n, true, 20_000)) ? n : `fewer than ${n}`
}

const agentPids = join(work, 'agent-pids')
const fakeAgent = writeFakeAgent(work, 'fake-agent', lingeringAgent({ pidFile: agentPids, print: ["'FAKE_AGENT'"] }))
const configPath = join(work, 'config.json')
writeFileSync(configPath, JSON.stringify({ tokenHash, repos: [{ id: 'app', name: 'app', path: repo }], llm: { providers: { claude: { command: fakeAgent } } } }))

const mainStub = join(work, 'main-stub.cjs')
writeFileSync(
  mainStub,
  `const { dialog, Notification } = require('electron')
globalThis.__dialogs = []
dialog.showMessageBox = async (...args) => {
  const o = args.find((a) => a && typeof a === 'object' && 'message' in a) ?? {}
  globalThis.__dialogs.push({ type: o.type ?? null, message: o.message })
  return { response: 0, checkboxChecked: false }
}
// main's OS notifications are recorded, not shown.
globalThis.__notes = []
Notification.isSupported = () => true
Notification.prototype.show = function () {
  globalThis.__notes.push({ title: this.title, body: this.body, n: this })
}
`
)

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

let daemon = null
let app = null
let sdk = null
const pageErrors = []
const watch = (page) => {
  page.on('pageerror', (e) => pageErrors.push(`PAGEERROR: ${String(e)}`))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
}

let exitCode = 1
let finished = false
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  sdk?.close()
  await closeApp(app)
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill()
    await Promise.race([new Promise((r) => daemon.once('exit', r)), sleep(5000).then(() => daemon.kill('SIGKILL'))])
  }
  await new Promise((r) => linear.close(() => r()))
  // Only the pids the fake agent wrote down, and only while they still run its script
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(
    exitCode === 0
      ? `SERVER WORKFLOWS TICKET SMOKE PASS (${checks.length} checks)`
      : `SERVER WORKFLOWS TICKET SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
  )
  process.exit(exitCode)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(`interrupted (${signal})`))
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

const connect = async (url, client) => {
  const c = new ServerConnection({ url, token, createSocket: globalSocketFactory, client })
  c.connect()
  await until(() => c.status, 'connected', 5000)
  return c
}

// ---- The workflows -------------------------------------------------------------------------------------

const node = (id, kind, x, config = {}) => ({ id, kind, position: { x, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const draft = (name, nodes, edges, enabled = true) => ({ name, enabled, inputs: [], nodes, edges, settings: { concurrency: 'skip' } })
/** Ticket trigger → one step → End */
const ticketDraft = (name, trigger, step, enabled = true) =>
  draft(name, [node('trigger', 'trigger.ticket', 0, trigger), { ...step, position: { x: 280, y: 0 } }, node('end', 'logic.end', 560)], [edge('trigger', 'next', step.id), edge(step.id, 'next', 'end')], enabled)
const noteStep = (note) => node('note1', 'action.setNote', 280, { mode: 'replace', note })
const statusStep = (status) => node('status1', 'action.setTicketStatus', 280, { status })
const onReviewDraft = ticketDraft('On review', { to: ['In Review'], from: [] }, noteStep('Ticket {{ ticket.id }}: {{ trigger.from }} → {{ trigger.to }}'))
const movesOnDraft = ticketDraft('Moves on', { to: ['In Review'], from: [] }, statusStep('Done'))
const whenDoneDraft = ticketDraft('When done', { to: ['Done'], from: [] }, noteStep('Done: {{ trigger.from }} → {{ trigger.to }}'))
const pingDraft = ticketDraft('Ping', { to: ['In Review'], from: [] }, statusStep('Done'))
const pongDraft = ticketDraft('Pong', { to: ['Done'], from: [] }, statusStep('In Review'))
const codeReviewDraft = ticketDraft('Code review', { to: ['In Code Review'], from: [] }, noteStep('Code review from {{ trigger.from }}'))
const shownDraft = ticketDraft('Shown', { to: ['In Review', 'Done'], from: ['In Progress'] }, noteStep('Shown'), false)
const LOOP_PROBLEM = /^ENG-7 started this workflow 10 times in the last hour: skipped until \d{2}:\d{2}$/

try {
  // ---- 1. The server, the fake Linear, and a project with two worktrees linked to ENG-7 --------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: {
        ...process.env,
        ...homeEnv(serverHome),
        XDG_STATE_HOME: join(serverHome, '.local', 'state'),
        SHELL: '/bin/sh',
        TREK_SERVER_LINEAR_URL: linearUrl,
        TREK_SERVER_TICKET_WATCH_MS: '1000'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    daemon = d
    let output = ''
    const timer = setTimeout(() => reject(new Error(`trek-server did not start:\n${output}`)), DAEMON_READY_MS)
    d.stdout.on('data', (b) => {
      output += b
      if (/listening on ws:\/\//.test(output)) {
        clearTimeout(timer)
        resolve()
      }
    })
    d.stderr.on('data', (b) => {
      output += b
      process.stderr.write(b)
    })
    d.once('exit', (code) => reject(new Error(`trek-server exited (${code}):\n${output}`)))
  })
  const url = `ws://127.0.0.1:${port}`
  sdk = await connect(url, 'server-workflows-ticket-smoke')
  check('the server offers the ticket trigger', sdk.welcome?.capabilities.includes('workflowTicketTrigger') ?? null, true)
  const { projectId } = await sdk.request('project.create', { name: 'tickets', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-y', createBranch: true })
  await sdk.request('branch.setTicket', { projectId, repoId, branch: 'feature-x', ticket: 'ENG-7' })
  await sdk.request('branch.setTicket', { projectId, repoId, branch: 'feature-y', ticket: 'ENG-7' })
  const worktrees = async () => (await project()).repositories[0].worktrees
  const wt = async (branch) => (await worktrees()).find((w) => w.branch === branch)
  const mainId = (await wt('main')).id
  const featureId = (await wt('feature-x')).id
  const featureYId = (await wt('feature-y')).id
  const featurePath = (await wt('feature-x')).path
  const branchData = async (branch) => (await project()).repositories[0].branchData?.[branch] ?? null
  check('both worktrees link ENG-7', [(await branchData('feature-x'))?.ticket ?? null, (await branchData('feature-y'))?.ticket ?? null], ['ENG-7', 'ENG-7'])

  const errText = (p) => p.then(() => 'ok', (e) => e?.message ?? String(e))
  const errCode = (p) => p.then(() => 'ok', (e) => e?.code ?? String(e))
  const stored = async (id) => (await project()).workflows?.find((w) => w.id === id) ?? null
  const save = async (d, id) => sdk.request('workflow.save', { projectId, workflow: id ? { ...d, id } : d })
  const turn = async (d, id, enabled) => save({ ...d, enabled }, id)
  const runOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
  const runsOf = async (workflowId) => (await sdk.request('workflowRun.list', { projectId, workflowId })).runs
  const runCount = async (workflowId) => (await runsOf(workflowId)).length
  const ended = (runId, status) => until(async () => (await runOf(runId)).status, status, 20_000)
  const allEnded = async (workflowId) => until(async () => (await runsOf(workflowId)).every((r) => r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled'), true, 20_000)

  // ---- 2. No key: the problem says so; nothing listening: no poll -----------------------------------------------

  const onReview = await save(onReviewDraft)
  check('"On review" saves with no problems (trigger.from / trigger.to are in scope)', onReview.problems, [])
  check('without a Linear key its trigger problem says so', await until(async () => (await stored(onReview.id))?.lastTriggerProblem?.text ?? null, NO_KEY), NO_KEY)
  check('…and Linear is never asked', linearRequests.length, 0)
  await turn(onReviewDraft, onReview.id, false)
  check('the key is accepted (checked with the fake Linear)', (await sdk.request('linear.setKey', { apiKey: LINEAR_KEY })).ok ?? null, true)
  // A negative: a fixed wait of several ticks
  await sleep(3500)
  check('with no ticket workflow on, the watcher polls nothing', polls(), 0)

  // ---- 3. On: a baseline, then one run per linked worktree, then nothing --------------------------------------

  await turn(onReviewDraft, onReview.id, true)
  check('turned on, the watcher polls ENG-7', await morePolls(2), 2)
  check('…once per poll, for both worktrees', linearRequests.filter((r) => r.kind === 'batch').at(-1)?.ids ?? null, ['ENG-7'])
  check('the first polls are a baseline: no run', await runCount(onReview.id), 0)
  moveEng7('eng-review')
  check('ENG-7 moved to In Review: one run per linked worktree', await until(() => runCount(onReview.id), 2, 20_000), 2)
  const reviewRuns = await runsOf(onReview.id)
  check('…on feature-x and feature-y, started by the ticket', reviewRuns.map((r) => [r.subject?.worktreeId ?? null, r.by, r.test ?? null]).sort(), [[featureId, 'ticket', null], [featureYId, 'ticket', null]].sort())
  check('…its trigger: In Progress → In Review, not by a workflow', pick((await runOf(reviewRuns[0].id)).trigger, TICKET_KEYS), { kind: 'ticket', by: 'ticket', test: false, from: 'In Progress', to: 'In Review', byWorkflow: false })
  check('…both succeed and write the note from the trigger', [
    await ended(reviewRuns[0].id, 'succeeded'),
    await ended(reviewRuns[1].id, 'succeeded'),
    await until(async () => (await branchData('feature-x'))?.note ?? null, 'Ticket ENG-7: In Progress → In Review'),
    await until(async () => (await branchData('feature-y'))?.note ?? null, 'Ticket ENG-7: In Progress → In Review')
  ], ['succeeded', 'succeeded', 'Ticket ENG-7: In Progress → In Review', 'Ticket ENG-7: In Progress → In Review'])
  check('a successful start clears the no-key problem', await until(async () => (await stored(onReview.id))?.lastTriggerProblem ?? null, null), null)
  await morePolls(2)
  check('the same status, polled again, starts nothing more', await runCount(onReview.id), 2)

  // ---- 4. A change a workflow made: byWorkflow ---------------------------------------------------------------

  await sdk.request('branch.setTicket', { projectId, repoId, branch: 'feature-y', ticket: null })
  await turn(onReviewDraft, onReview.id, false)
  const movesOn = await save(movesOnDraft)
  const whenDone = await save(whenDoneDraft)
  check('"Moves on" and "When done" save with no problems', [movesOn.problems, whenDone.problems], [[], []])
  moveEng7('eng-progress')
  await morePolls(2)
  check('ENG-7 back to In Progress starts neither', [await runCount(movesOn.id), await runCount(whenDone.id)], [0, 0])
  moveEng7('eng-review')
  check('ENG-7 to In Review starts "Moves on" once, on feature-x only', await until(() => runCount(movesOn.id), 1, 20_000), 1)
  const movesRun = (await runsOf(movesOn.id))[0]
  check('…on feature-x, In Progress → In Review, not by a workflow', [movesRun.subject?.worktreeId ?? null, pick((await runOf(movesRun.id)).trigger, TICKET_KEYS)], [featureId, { kind: 'ticket', by: 'ticket', test: false, from: 'In Progress', to: 'In Review', byWorkflow: false }])
  check('…which sets ENG-7 to Done', [await ended(movesRun.id, 'succeeded'), await until(() => issueState(), 'Done'), linearMutations], ['succeeded', 'Done', [{ issue: 'ENG-7', stateId: 'eng-done' }]])
  check('that change starts "When done" once', await until(() => runCount(whenDone.id), 1, 20_000), 1)
  const doneRun = (await runsOf(whenDone.id))[0]
  check('…In Review → Done, by a workflow', pick((await runOf(doneRun.id)).trigger, TICKET_KEYS), { kind: 'ticket', by: 'ticket', test: false, from: 'In Review', to: 'Done', byWorkflow: true })
  check('…on feature-x, writing its note', [doneRun.subject?.worktreeId ?? null, await ended(doneRun.id, 'succeeded'), await until(async () => (await branchData('feature-x'))?.note ?? null, 'Done: In Review → Done')], [featureId, 'succeeded', 'Done: In Review → Done'])
  check('feature-y, unlinked, got nothing', (await branchData('feature-y'))?.note ?? null, 'Ticket ENG-7: In Progress → In Review')

  // ---- 5. Ping-pong: ten starts each, then the loop guard ----------------------------------------------------

  await turn(movesOnDraft, movesOn.id, false)
  await turn(whenDoneDraft, whenDone.id, false)
  const ping = await save(pingDraft)
  const pong = await save(pongDraft)
  check('"Ping" and "Pong" save with no problems', [ping.problems, pong.problems], [[], []])
  await morePolls(2)
  check('ENG-7 still Done (already seen): neither starts', [await runCount(ping.id), await runCount(pong.id)], [0, 0])
  moveEng7('eng-review')
  const loopText = await until(async () => LOOP_PROBLEM.test((await stored(ping.id))?.lastTriggerProblem?.text ?? ''), true, 120_000)
  check('ENG-7 to In Review sets them going until the loop guard stops "Ping"', loopText, true)
  console.log(`     the problem: ${(await stored(ping.id))?.lastTriggerProblem?.text}`)
  await allEnded(ping.id)
  await allEnded(pong.id)
  check('…after ten runs each', [await runCount(ping.id), await runCount(pong.id)], [10, 10])
  check('…all of which succeeded', [...(await runsOf(ping.id)), ...(await runsOf(pong.id))].every((r) => r.status === 'succeeded'), true)
  check('…leaving ENG-7 at In Review ("Pong" set it last)', issueState(), 'In Review')
  check('…after 21 status updates in all', linearMutations.length, 21)
  await morePolls(2)
  check('the loop has stopped: no more runs', [await runCount(ping.id), await runCount(pong.id)], [10, 10])
  check('"Pong" has no problem', (await stored(pong.id))?.lastTriggerProblem ?? null, null)

  // ---- 6. A renamed status starts nothing; a real change to it does ----------------------------------------

  await turn(pingDraft, ping.id, false)
  await turn(pongDraft, pong.id, false)
  const codeReview = await save(codeReviewDraft)
  check('"Code review" saves with no problems (the name is not checked against Linear)', codeReview.problems, [])
  // Its baseline first (a project that stopped listening starts again from one), so the rename is a change it sees
  await morePolls(2)
  stateOf('eng-review').name = 'In Code Review'
  await morePolls(2)
  check('In Review renamed In Code Review (same state): no run', await runCount(codeReview.id), 0)
  moveEng7('eng-todo')
  await morePolls(2)
  check('ENG-7 to Todo: no run', await runCount(codeReview.id), 0)
  moveEng7('eng-review')
  check('ENG-7 back to In Code Review: one run', await until(() => runCount(codeReview.id), 1, 20_000), 1)
  const codeRun = (await runsOf(codeReview.id))[0]
  check('…Todo → In Code Review', pick((await runOf(codeRun.id)).trigger, TICKET_KEYS), { kind: 'ticket', by: 'ticket', test: false, from: 'Todo', to: 'In Code Review', byWorkflow: false })
  await ended(codeRun.id, 'succeeded')

  // ---- 7. Test events through the protocol ---------------------------------------------------------------------

  const testEvent = { from: 'Todo', to: 'In Code Review', byWorkflow: false }
  check('a test event on main (no ticket) is refused', await errText(sdk.request('workflow.run', { projectId, workflowId: codeReview.id, worktreeId: mainId, inputs: {}, trigger: testEvent })), 'this worktree has no linked ticket')
  check('…and one with a field the trigger lacks', await errCode(sdk.request('workflow.run', { projectId, workflowId: codeReview.id, worktreeId: featureId, inputs: {}, trigger: { ...testEvent, event: 'merged' } })), 'BAD_REQUEST')
  check('…and one with a status name over 100 characters', await errCode(sdk.request('workflow.run', { projectId, workflowId: codeReview.id, worktreeId: featureId, inputs: {}, trigger: { ...testEvent, to: 'x'.repeat(101) } })), 'BAD_REQUEST')
  check('…and neither started a run', await runCount(codeReview.id), 1)

  // ---- 8. The app: the palette, the cards, the inspector, the Run dialog, the run view -------------------------

  const shown = await save(shownDraft)
  check('"Shown" saves (off) with no problems', [shown.problems, (await stored(shown.id))?.enabled ?? null], [[], false])
  const env = { ...process.env, ...homeEnv(appHome), XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.TREK_SERVER_LINEAR_URL
  delete env.TREK_SERVER_TICKET_WATCH_MS
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entry = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Remote', url: u, token: t }), [url, token])
  check("main's connection to the server is up", await until(async () => (await win.evaluate(() => window.api.appServers.links())).servers.find((s) => s.id === entry.id)?.status ?? null, 'connected'), 'connected')
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'tickets', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check('the window lists the three worktrees', await until(() => rows.count(), 3), 3)
  check("the window's ticket trigger feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowTicketTrigger), true), true)

  const panel = win.locator('.workflows-panel')
  const canvas = panel.locator('.wf-canvas')
  const inspector = panel.locator('.wf-inspector')
  const card = (id) => canvas.locator(`.wf-node[data-step="${id}"]`)
  const summary = (id) => card(id).locator('.wf-node-summary').textContent().catch(() => null)
  const openEditor = async (workflowId) => {
    await win.evaluate((id) => window.__store.getState().showWorkflow(id), workflowId)
    await until(() => panel.isVisible(), true)
    await panel.locator('.settings-tab:text-is("Editor")').click()
  }
  const viewport = () => canvas.locator('.react-flow__viewport').getAttribute('style')
  const settle = async () => {
    let last = null
    let now = await viewport()
    for (let i = 0; now !== last; i++) {
      if (i >= 20) throw new Error('the canvas never settled')
      await sleep(300)
      ;[last, now] = [now, await viewport()]
    }
  }
  /** The step the inspector shows (its aria-label is "<label> <id>") */
  const inspected = async () => ((await inspector.getAttribute('aria-label').catch(() => null)) ?? '').split(' ').at(-1)
  /** Select a card: fit the view, click it, until the inspector shows it */
  const selectStep = async (id) => {
    for (let i = 0; i < 3 && (await inspected()) !== id; i++) {
      await settle()
      await canvas.locator('.react-flow__controls-fitview').click()
      await settle()
      await card(id).click()
      await until(inspected, id, 3000)
    }
    return inspected()
  }

  await openEditor(onReview.id)
  const triggerKinds = () => panel.locator('.wf-palette-item.group-trigger').evaluateAll((els) => els.map((e) => e.dataset.kind))
  check("the palette's Triggers offer the ticket trigger", await until(async () => (await triggerKinds()).includes('trigger.ticket'), true), true)
  check('"On review"\'s card: Ticket → In Review', await until(() => summary('trigger'), 'Ticket → In Review'), 'Ticket → In Review')
  await openEditor(shown.id)
  check('"Shown"\'s card names From and both To statuses', await until(() => summary('trigger'), 'Ticket In Progress → In Review, Done'), 'Ticket In Progress → In Review, Done')
  check('its trigger is selected in the inspector', await selectStep('trigger'), 'trigger')
  const boxes = (which) =>
    inspector
      .locator(`.wf-trigger-ticket-${which} label:has(input[data-status])`)
      .evaluateAll((els) => els.map((l) => [l.querySelector('input').dataset.status, l.querySelector('input').checked, l.textContent.trim()]))
      .catch(() => null)
  const TO_BOXES = [
    ['In Review', true, 'In Review (not found in Linear)'],
    ['Backlog', false, 'Backlog'],
    ['Todo', false, 'Todo'],
    ['In Progress', false, 'In Progress'],
    ['In Code Review', false, 'In Code Review (ENG)'],
    ['Done', true, 'Done'],
    ['Canceled', false, 'Canceled']
  ]
  check("…To: the fake teams' statuses with team hints, the stored name Linear lacks first and marked, the stored ones ticked", await until(() => boxes('to'), TO_BOXES), TO_BOXES)
  check('…From: not any status', await inspector.locator('.wf-trigger-ticket-from input.wf-ticket-any').isChecked().catch(() => null), false)
  check('…In Progress ticked', await until(async () => ((await boxes('from')) ?? []).filter(([, on]) => on).map(([name]) => name), ['In Progress']), ['In Progress'])
  check('…and the note', ((await inspector.locator('.wf-trigger-ticket-note').textContent().catch(() => '')) ?? '').trim(), 'Runs for worktrees with a linked ticket. Checked about once a minute.')

  // The Run dialog: a test event for "Code review", on feature-x
  await win.evaluate((id) => window.__store.getState().showWorkflow(id), codeReview.id)
  await panel.locator('.automation-actions button', { hasText: 'Run…' }).click()
  const dialog = win.locator('.workflow-run-dialog')
  check('the Run dialog has a Test event section', await until(() => dialog.locator('.workflow-test-event').count(), 1), 1)
  check('…with From and To prefilled from the sample', [
    await until(() => dialog.locator('select[aria-label="Changed from"]').inputValue().catch(() => null), 'In Progress'),
    await dialog.locator('select[aria-label="Changed to"]').inputValue().catch(() => null)
  ], ['In Progress', 'In Code Review'])
  check("…From offers Linear's statuses (any status)", await until(() => dialog.locator('select[aria-label="Changed from"] option').evaluateAll((els) => els.map((e) => e.value)).catch(() => null), ['Backlog', 'Todo', 'In Progress', 'In Code Review', 'Done', 'Canceled']), ['Backlog', 'Todo', 'In Progress', 'In Code Review', 'Done', 'Canceled'])
  await dialog.locator(`select:has(option[value="${featurePath}"])`).selectOption(featurePath)
  await dialog.locator('button[type="submit"]').click()
  check('the dialog closes on the run', await until(() => dialog.count(), 0), 0)
  check('…a second "Code review" run', await until(() => runCount(codeReview.id), 2), 2)
  const testRun = (await runsOf(codeReview.id))[0]
  check('…a test run by the user, on feature-x', [testRun.by, testRun.test ?? null, testRun.subject?.worktreeId ?? null], ['user', true, featureId])
  check('…with the sample event', pick((await runOf(testRun.id)).trigger, TICKET_KEYS), { kind: 'ticket', by: 'user', test: true, from: 'In Progress', to: 'In Code Review', byWorkflow: false })
  const head = panel.locator('.workflow-run-view .workflow-run-head')
  const headText = async () => ((await head.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ')
  check('the run view says who and what started it', await until(async () => {
    const t = await headText()
    return t.includes('Started by you (test)') && t.includes('Ticket: In Progress → In Code Review')
  }, true), true)
  // "When done"'s run: the change "Moves on" made
  await win.evaluate(([id, runId]) => window.__store.getState().showWorkflow(id, runId), [whenDone.id, doneRun.id])
  check('"When done"\'s run reads: started by a ticket status change, In Review → Done (by a workflow)', await until(async () => {
    const t = await headText()
    return t.includes('Started by a ticket status change') && t.includes('Ticket: In Review → Done (by a workflow)')
  }, true), true)

  // ---- 9. W7c, any ticket: a search, a baseline, a ticket entering (and again), a failed search, the providers --------

  check('the server offers the extras', sdk.welcome?.capabilities.includes('workflowExtras') ?? null, true)
  const { providers: searchProviders } = await sdk.request('workflow.ticketSearchProviders', { projectId })
  check('workflow.ticketSearchProviders lists Linear, which can search', searchProviders.find((p) => p.id === 'linear') ?? null, { id: 'linear', name: 'Linear', canSearch: true })
  check('…and nothing has searched Linear yet', searches(), 0)
  const anyDraft = (provider, enabled = true) =>
    ticketDraft('Any ticket', { scope: 'any', provider, statuses: ['In Review'] }, node('wt1', 'action.createWorktree', 280, { repositoryId: repoId, branch: 'fix/{{ trigger.ticket.id }}' }), enabled)
  const anyTicket = await save(anyDraft('linear'))
  check('"Any ticket" saves with no problems, on', [anyTicket.problems, (await stored(anyTicket.id))?.enabled ?? null], [[], true])
  // The first good answer is the baseline: ENG-30, already In Review, starts nothing (ENG-31, Todo, isn't asked for)
  check('turned on, the search watch searches Linear', await moreSearches(2), 2)
  check('…for In Review, anyone\'s', linearRequests.filter((r) => r.kind === 'search').at(-1)?.filter ?? null, { state: { name: { in: ['In Review'] } } })
  check('the first searches are a baseline: no run', await runCount(anyTicket.id), 0)
  const worktreesBefore = (await worktrees()).map((w) => w.id)
  SEARCH.push(searchTicket('ENG-40', 'Fix the search', 'In Review'))
  check('ENG-40 enters In Review: one run', await until(() => runCount(anyTicket.id), 1, 20_000), 1)
  const anyRun = (await runsOf(anyTicket.id))[0]
  const anyRunFull = await runOf(anyRun.id)
  const ANY_KEYS = ['kind', 'by', 'test', 'scope', 'event']
  check('…started by the ticket, its trigger: entered, any ticket', pick(anyRunFull.trigger, ANY_KEYS), { kind: 'ticket', by: 'ticket', test: false, scope: 'any', event: 'entered' })
  check('…trigger.ticket is ENG-40 as the search found it', pick(anyRunFull.trigger.ticket, ['id', 'status', 'title', 'url']), { id: 'ENG-40', status: 'In Review', title: 'Fix the search', url: 'https://linear.app/smoke/issue/ENG-40' })
  check('…keyed for concurrency on the ticket', anyRunFull.concurrencyKey, 'ticket:ENG-40')
  check('…it succeeds', await ended(anyRun.id, 'succeeded'), 'succeeded')
  const fixWt = await until(async () => (await wt('fix/ENG-40'))?.isMain ?? null, false)
  check('…with a new worktree on fix/ENG-40', fixWt, false)
  const fixId = (await wt('fix/ENG-40'))?.id ?? null
  // It started with no worktree: its subject is only the one its Create worktree step made
  check("…the run's subject is that new worktree, which wasn't there before it", [(await runOf(anyRun.id)).subject?.worktreeId === fixId, worktreesBefore.includes(fixId)], [true, false])
  await moreSearches(2)
  check('ENG-40 still In Review, searched again: no more runs', await runCount(anyTicket.id), 1)
  // Leaves, then enters again: a second run (its branch freed first, so Create worktree can make it again)
  await sdk.request('worktree.remove', { projectId, worktreeId: fixId })
  await until(async () => (await wt('fix/ENG-40')) ?? null, null)
  spawnSync('git', ['-C', repo, 'branch', '-D', 'fix/ENG-40'])
  SEARCH.splice(SEARCH.findIndex((t) => t.identifier === 'ENG-40'), 1)
  await moreSearches(2)
  check('ENG-40 leaves In Review: no run', await runCount(anyTicket.id), 1)
  SEARCH.push(searchTicket('ENG-40', 'Fix the search', 'In Review'))
  check('…and enters again: a second run', await until(() => runCount(anyTicket.id), 2, 20_000), 2)
  const againRun = (await runsOf(anyTicket.id)).find((r) => r.id !== anyRun.id)
  check('…for ENG-40 again, and it succeeds', [(await runOf(againRun.id)).trigger.ticket?.id ?? null, await ended(againRun.id, 'succeeded')], ['ENG-40', 'succeeded'])
  // A failed search is the workflow's problem at once; the next good one clears it
  const SEARCH_FAILED = 'Ticket search failed: Linear: Rate limit exceeded'
  searchFails = true
  check('a failed search shows on the workflow', await until(async () => (await stored(anyTicket.id))?.lastTriggerProblem?.text ?? null, SEARCH_FAILED, 20_000), SEARCH_FAILED)
  searchFails = false
  check('…and a good one clears it', await until(async () => (await stored(anyTicket.id))?.lastTriggerProblem ?? null, null, 20_000), null)
  check('…starting nothing (what was seen was kept)', await runCount(anyTicket.id), 2)
  // A provider that can't search is an error on save (stored off); one that isn't on is a warning, and the watch says so
  const azure = searchProviders.find((p) => p.id === 'azure-devops') ?? null
  if (azure) {
    check('Azure DevOps is listed, and it cannot search', azure, { id: 'azure-devops', name: 'Azure DevOps', canSearch: false })
    const onAzure = await save(anyDraft('azure-devops'), anyTicket.id)
    check('saving it for Azure DevOps answers the error', onAzure.problems.map((p) => [p.severity, p.nodeId ?? null, p.field ?? null, p.message]), [['error', 'trigger', 'provider', "Azure DevOps can't search tickets yet"]])
    check('…and stores it off', (await stored(anyTicket.id))?.enabled ?? null, false)
  } else console.log('     (Azure DevOps is not on in this project: its save check is skipped)')
  const unknown = await save(anyDraft('no-such-tracker'), anyTicket.id)
  check('saving it for a provider not on here answers a warning', unknown.problems.map((p) => [p.severity, p.nodeId ?? null, p.field ?? null, p.message]), [['warning', 'trigger', 'provider', "that ticket provider isn't on in this project"]])
  check('…and stores it on', (await stored(anyTicket.id))?.enabled ?? null, true)
  const NOT_ON = "Ticket search failed: no-such-tracker isn't on in this project"
  check('…where the search watch says so', await until(async () => (await stored(anyTicket.id))?.lastTriggerProblem?.text ?? null, NOT_ON, 20_000), NOT_ON)
  await turn(anyDraft('linear'), anyTicket.id, false)
  check('…and it ran nothing more', await runCount(anyTicket.id), 2)

  // ---- 10. The end -----------------------------------------------------------------------------------------

  check('every Linear request carried the key', [...new Set(linearRequests.map((r) => r.auth))], [LINEAR_KEY])
  check('…and was one the plugin makes', [...new Set(linearRequests.map((r) => r.kind))].sort(), ['batch', 'issue', 'search', 'states', 'update', 'viewer'])
  const held = await win.evaluate(() => [JSON.stringify(window.__store.getState()), document.documentElement.outerHTML].join('\n'))
  check("the renderer's store and page never hold the server token or the Linear key", [held.includes(token), held.includes(LINEAR_KEY)], [false, false])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
