// scripts/server-workflows-writes-smoke.mjs — workflow writes (W3b): Set ticket status, Comment on PR, the Approved event;
// and (W5) a step gating on its ticket's and PR's data, read just before it runs, and the PR trigger's Opened event.
//
// Run: npm run smoke:server-workflows-writes   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and:
//   - TREK_SERVER_LINEAR_URL pointed at a fake Linear GraphQL endpoint in this process: two teams (ENG with In Review,
//     OPS without), their workflow states in two pages, issues ENG-7 (In Progress) and OPS-3 (Todo), and issueUpdate;
//     W5: the key's viewer (u-me) and an issue's details (ENG-7: assigned to u-me, priority 2 = high, label bug);
//     Read ticket: ENG-7's link, branch name (sam/eng-7-fix-login) and two attached GitHub PRs (#12 open and newer, #4 merged);
//   - TREK_SERVER_GH pointed at a signed-in stub gh: `api graphql` answers from a file this script rewrites (polled every
//     second, TREK_SERVER_PR_POLL_MS), `pr comment` records its arguments and stdin and prints a comment URL;
//   - a lingering fake agent.
// No real Linear, gh, agent or network. The built app runs with a temp HOME and --user-data-dir, no Local server, and
// main's dialogs and notifications stubbed.
//
// Worktrees: feature-x (ticket ENG-7, PR #12), ops-y (ticket OPS-3), main (neither). Workflows, saved through the sdk:
//   - "Ship it": Run by hand → Set ticket status (In Review) → Comment on PR ("Moved to {{ steps.status1.status }}"),
//     run on feature-x: one Linear mutation, one gh comment with that body, history lines ticket.status and pr.comment;
//   - "Status only": Run by hand → Set ticket status (In Review): on feature-x again it changes nothing; on ops-y it
//     fails (OPS has no In Review); on main it fails (no ticket); later stored as "Ready for QA", not in the list;
//   - "Comment only": Run by hand → Comment on PR, on main: fails (no linked PR);
//   - "On approval": On a PR event (approved) → Set note "Review: {{ trigger.event }}", with feature-x's PR watched:
//     unchanged polls start nothing; the review decision turning APPROVED starts one run; the next polls none; the
//     watch reports nothing for it;
//   - W5 "Gate on data": Run by hand → If `pr.checks == "passing" && ticket.assignedToMe && ticket.priority == "high"` →
//     (true) Set note "Ready: {{ ticket.title }} ({{ pr.number }})" → End, (false) End as failed. On feature-x with the
//     PR's checks passing it succeeds and writes "Ready: Fix login (12)", the If's step records both reads, Linear got one
//     details and one viewer request (the note step reuses the run's reads); with a failing check it ends failed by the
//     If's false port, Linear asked for the details again but not the viewer;
//   - W5 "On open": On a PR event (opened) → Set note "Opened: {{ trigger.event }}": feature-x's PR, linked in section 1
//     and never read by the watch, is still marked; turning the workflow on starts one run (event opened) and clears the
//     mark, later polls start nothing; unlinking and linking the PR again starts one more.
//   - Read ticket "Read ticket": Run by hand (input ticket) → Read ticket → If started and a PR → Create worktree on the
//     ticket's branch → Link pull request (the ticket's PR) → End, started with no worktree and ticket ENG-7: it succeeds,
//     the step's outputs carry the link, branch, PR (#12, the open one) and its count (2), the project has a new worktree
//     on sam/eng-7-fix-login with that PR linked; with ENG-404 (not in the fake) it fails at the Read ticket step.
// Also checked: the capability and the window's feature, the palette's two actions, the card summaries, the status
// select and its hints, the PR trigger's review checkboxes, the History page, every Linear request carrying the key,
// every gh call, no page errors, no error dialogs, neither the token nor the Linear key in the renderer.
//
// Prints SERVER WORKFLOWS WRITES SMOKE PASS (n checks) or SERVER WORKFLOWS WRITES SMOKE FAIL and exits 0 or 1.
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
import { PR_TRIGGER_EVENTS } from '../src/shared/model/workflows.ts'
import { PR_QUERY } from '../plugins/github/server/query.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'
import { homeEnv } from './smokeShell.mjs'
import { writeFakeAgent, lingeringAgent, isFakeAgentCommand } from './fakeAgent.mjs'

const WATCHDOG_MS = 210_000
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

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const token = randomBytes(16).toString('base64url')
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')
const LINEAR_KEY = `lin_api_${randomBytes(8).toString('hex')}`
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-writes-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const PR_URL = 'https://github.com/acme/app/pull/12'
const COMMENT_URL = `${PR_URL}#issuecomment-1001`
const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

// ---- The fake Linear ---------------------------------------------------------
// Two teams' workflow states, served in two pages (ENG, then OPS); ENG has In Review, OPS hasn't.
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
const ISSUES = [
  // W5: description, priority (Linear's 2 = high), assignee and labels: only the details query (detailsOf) reads them
  // Read ticket: branchName and attachments (Linear's GitHub attachments: url, createdAt, metadata.status, sourceType)
  {
    id: 'issue-eng-7', identifier: 'ENG-7', title: 'Fix login', team: 'ENG', stateId: 'eng-progress', description: '', priority: 2, assignee: { id: 'u-me', name: 'Sam' }, labels: ['bug'],
    branchName: 'sam/eng-7-fix-login',
    attachments: [
      { url: PR_URL, createdAt: '2026-12-01T00:00:00.000Z', metadata: { status: 'open' }, sourceType: 'github' },
      { url: 'https://github.com/acme/app/pull/4', createdAt: '2026-11-01T00:00:00.000Z', metadata: { status: 'merged' }, sourceType: 'github' }
    ]
  },
  { id: 'issue-ops-3', identifier: 'OPS-3', title: 'Rotate the certs', team: 'OPS', stateId: 'ops-todo' }
]
const stateOf = (id) => STATES.find((s) => s.id === id)
const issueState = (identifier) => stateOf(ISSUES.find((i) => i.identifier === identifier).stateId).name
const stateNode = (s) => ({ id: s.id, name: s.name, type: s.type, color: s.color, position: s.position, team: { key: s.team } })
const linearRequests = []
const linearMutations = []
// Matches the Linear plugin's own queries (plugins/linear/server/linearService.ts: STATES_QUERY, ISSUE_STATES_QUERY,
// SET_STATE_MUTATION; W5: ISSUE_DETAILS_QUERY, VIEWER_QUERY) by their variables, as scripts/linearPlugin.test.mjs's
// linearWritesStub answers them.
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
    linearRequests.push({ auth: req.headers.authorization, query, variables: v })
    if (req.headers.authorization !== LINEAR_KEY) return json(401, {})
    // The key check asks the viewer's name; W5's assignedToMe its id
    if (/\bviewer\b/.test(query)) return json(200, { data: { viewer: { id: 'u-me', name: 'Smoke Tester' } } })
    if (query.includes('issueUpdate')) {
      // SET_STATE_MUTATION: { id: the issue's internal id (from the look-up), stateId }
      const issue = ISSUES.find((i) => i.id === v.id) ?? null
      const state = stateOf(v.stateId) ?? null
      linearMutations.push({ issue: issue?.identifier ?? null, stateId: state?.id ?? null })
      if (!issue || !state || state.team !== issue.team) return json(200, { data: { issueUpdate: { success: false, issue: null } } })
      issue.stateId = state.id
      return json(200, { data: { issueUpdate: { success: true, issue: { state: { name: state.name } } } } })
    }
    if (query.includes('workflowStates')) {
      // STATES_QUERY: { first: 250, after }. Page 1 (after null): ENG's states; page 2 (after "page-2"): OPS's
      const second = v.after === 'page-2'
      const nodes = STATES.filter((s) => s.team === (second ? 'OPS' : 'ENG')).map(stateNode)
      return json(200, { data: { workflowStates: { nodes, pageInfo: { hasNextPage: !second, endCursor: second ? 'page-end' : 'page-2' } } } })
    }
    if (query.includes('issue(id: $id)') && query.includes('assignee')) {
      // W5's ISSUE_DETAILS_QUERY: { id: the identifier }. Title, description, priority, state, assignee, labels (Read ticket: url, branchName, attachments)
      const issue = ISSUES.find((i) => i.identifier === v.id)
      if (!issue) return json(200, { data: { issue: null }, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      const state = stateOf(issue.stateId)
      return json(200, {
        data: {
          issue: {
            title: issue.title,
            url: `https://linear.app/smoke/issue/${issue.identifier}`,
            branchName: issue.branchName ?? '',
            attachments: { nodes: issue.attachments ?? [] },
            description: issue.description ?? '',
            priority: issue.priority ?? 0,
            state: { name: state.name, type: state.type },
            assignee: issue.assignee ?? null,
            labels: { nodes: (issue.labels ?? []).map((name) => ({ name })) }
          }
        }
      })
    }
    if (query.includes('issue(id: $id)')) {
      // ISSUE_STATES_QUERY: { id: the identifier }. The issue, its state and its own team's states
      const issue = ISSUES.find((i) => i.identifier === v.id)
      if (!issue) return json(200, { data: { issue: null }, errors: [{ message: 'Entity not found: Issue - Could not find referenced Issue.' }] })
      const states = STATES.filter((s) => s.team === issue.team).map((s) => ({ id: s.id, name: s.name }))
      return json(200, { data: { issue: { id: issue.id, state: { name: stateOf(issue.stateId).name }, team: { key: issue.team, states: { nodes: states } } } } })
    }
    // The ticket chips' batch look-up (fetchBatch): one aliased field per id ($i0, $i1, …)
    const out = {}
    for (const [alias, id] of Object.entries(v)) {
      const issue = ISSUES.find((i) => i.identifier === id)
      const state = issue ? stateOf(issue.stateId) : null
      out[alias] = issue ? { identifier: issue.identifier, title: issue.title, url: `https://linear.app/smoke/issue/${issue.identifier}`, state: { name: state.name, type: state.type, color: state.color } } : null
    }
    return json(200, { data: out })
  })
})
await new Promise((r) => linear.listen(0, '127.0.0.1', r))
const linearUrl = `http://127.0.0.1:${linear.address().port}/graphql`
const statePages = () => linearRequests.filter((r) => r.query.includes('workflowStates')).length
/** W5: detailsOf's requests (an issue's details; the key's own user) */
const detailRequests = () => linearRequests.filter((r) => r.query.includes('issue(id: $id)') && r.query.includes('assignee')).length
const viewerIdRequests = () => linearRequests.filter((r) => /\bviewer\s*\{\s*id\b/.test(r.query)).length

// ---- The stub gh ---------------------------------------------------------------
// `auth status`: signed in. `api graphql`: gh-pr.json. `pr comment`: its args and stdin to gh-comments, a URL on stdout.
const stubs = join(work, 'stubs')
mkdirSync(stubs)
const prJson = join(work, 'gh-pr.json')
const ghCalls = join(work, 'gh-calls')
const ghComments = join(work, 'gh-comments')
const ghLauncher = writeFakeAgent(
  stubs,
  'gh',
  [
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(ghCalls)}, args.join(' ') + '\\n')`,
    'process.exitCode = 1',
    "if (args[0] === 'auth') {",
    '  process.exitCode = 0',
    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
    `  if (existsSync(${JSON.stringify(prJson)})) {`,
    `    process.stdout.write(readFileSync(${JSON.stringify(prJson)}))`,
    '    process.exitCode = 0',
    "  } else process.stderr.write('HTTP 401: Bad credentials\\n')",
    "} else if (args[0] === 'pr' && args[1] === 'comment') {",
    "  const body = readFileSync(0, 'utf8')",
    `  appendFileSync(${JSON.stringify(ghComments)}, JSON.stringify({ args, body }) + '\\n')`,
    `  process.stdout.write(${JSON.stringify(COMMENT_URL)} + '\\n')`,
    '  process.exitCode = 0',
    '}'
  ].join('\n')
)
const ghStub = process.platform === 'win32' ? join(stubs, 'gh.mjs') : ghLauncher
// The answer to PR_QUERY (with Task 3's `reviewDecision`): no checks, no reviews or comments; `reviewDecision` is what
// section 7 flips. No review nodes on purpose: another person's review counts as a comment on a watched PR (a prompt).
const pr = (overrides = {}) => {
  const o = { number: 12, state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'aaa', author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', reviews: [], comments: [], checks: null, ...overrides }
  const pullRequest = {
    number: o.number,
    state: o.state,
    mergeable: o.mergeable,
    headRefOid: o.headRefOid,
    author: o.author,
    reviewDecision: o.reviewDecision,
    reviews: { nodes: o.reviews },
    comments: { nodes: o.comments },
    // W5: `checks` (CheckRun nodes) for the data gate; null, no checks, everywhere else
    commits: { nodes: [{ commit: { statusCheckRollup: o.checks === null ? null : { contexts: { nodes: o.checks } } } }] }
  }
  writeFileSync(prJson, JSON.stringify({ data: { viewer: { login: 'agent' }, repository: { pullRequest } } }))
}
pr()
const prViews = () => (existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8').trim().split('\n').filter((l) => l.startsWith('api graphql')) : [])
const comments = () => (existsSync(ghComments) ? readFileSync(ghComments, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

const agentPids = join(work, 'agent-pids')
const fakeAgent = writeFakeAgent(work, 'fake-agent', lingeringAgent({ pidFile: agentPids, print: ["'FAKE_AGENT'"] }))
const launches = () => (existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').filter(Boolean).length : 0)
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
      ? `SERVER WORKFLOWS WRITES SMOKE PASS (${checks.length} checks)`
      : `SERVER WORKFLOWS WRITES SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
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
const draft = (name, nodes, edges) => ({ name, enabled: true, inputs: [], nodes, edges, settings: { concurrency: 'skip' } })
const COMMENT_BODY = 'Moved to {{ steps.status1.status }}'
const shipDraft = draft(
  'Ship it',
  [node('trigger', 'trigger.manual', 0), node('status1', 'action.setTicketStatus', 280, { status: 'In Review' }), node('comment1', 'action.commentOnPr', 560, { body: COMMENT_BODY }), node('end', 'logic.end', 840)],
  [edge('trigger', 'next', 'status1'), edge('status1', 'next', 'comment1'), edge('comment1', 'next', 'end')]
)
const statusDraft = (status) =>
  draft('Status only', [node('trigger', 'trigger.manual', 0), node('status1', 'action.setTicketStatus', 280, { status }), node('end', 'logic.end', 560)], [edge('trigger', 'next', 'status1'), edge('status1', 'next', 'end')])
const commentDraft = draft('Comment only', [node('trigger', 'trigger.manual', 0), node('comment1', 'action.commentOnPr', 280, { body: 'Hello' }), node('end', 'logic.end', 560)], [edge('trigger', 'next', 'comment1'), edge('comment1', 'next', 'end')])
const approvalDraft = draft(
  'On approval',
  [node('trigger', 'trigger.pr', 0, { events: ['approved'] }), node('note1', 'action.setNote', 280, { note: 'Review: {{ trigger.event }}', mode: 'replace' }), node('end', 'logic.end', 560)],
  [edge('trigger', 'next', 'note1'), edge('note1', 'next', 'end')]
)
// W5: the If reads the PR's checks and the ticket's assignee and priority; the note, its title and the PR's number
const GATE = 'pr.checks == "passing" && ticket.assignedToMe && ticket.priority == "high"'
const gateDraft = draft(
  'Gate on data',
  [
    node('trigger', 'trigger.manual', 0),
    node('if1', 'logic.if', 280, { condition: GATE }),
    node('note1', 'action.setNote', 560, { note: 'Ready: {{ ticket.title }} ({{ pr.number }})', mode: 'replace' }),
    node('done', 'logic.end', 840),
    node('notReady', 'logic.end', 560, { outcome: 'failed' })
  ],
  [edge('trigger', 'next', 'if1'), edge('if1', 'true', 'note1'), edge('note1', 'next', 'done'), edge('if1', 'false', 'notReady')]
)
const openedDraft = draft(
  'On open',
  [node('trigger', 'trigger.pr', 0, { events: ['opened'] }), node('note1', 'action.setNote', 280, { note: 'Opened: {{ trigger.event }}', mode: 'replace' }), node('end', 'logic.end', 560)],
  [edge('trigger', 'next', 'note1'), edge('note1', 'next', 'end')]
)
// Read ticket: Run by hand (input ticket) → Read ticket → If started and a PR → Create worktree on the ticket's branch →
// Link pull request (the ticket's PR) → End; no worktree before the Create worktree step
const readTicketDraft = (repositoryId) => ({
  ...draft(
    'Read ticket',
    [
      node('trigger', 'trigger.manual', 0),
      node('read1', 'action.readTicket', 280, { ticket: '{{ inputs.ticket }}' }),
      node('if1', 'logic.if', 560, { condition: 'steps.read1.statusKind == "started" && steps.read1.pr != null' }),
      node('wt1', 'action.createWorktree', 840, { repositoryId, branch: '{{ steps.read1.branchName }}' }),
      node('link1', 'action.linkPr', 1120, { url: '{{ steps.read1.pr }}' }),
      node('done', 'logic.end', 1400),
      node('notReady', 'logic.end', 840, { outcome: 'failed' })
    ],
    [edge('trigger', 'next', 'read1'), edge('read1', 'next', 'if1'), edge('if1', 'true', 'wt1'), edge('wt1', 'next', 'link1'), edge('link1', 'next', 'done'), edge('if1', 'false', 'notReady')]
  ),
  inputs: [{ key: 'ticket', label: 'Ticket', type: 'string', required: true }]
})
const CHECK_OK = { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }
const CHECK_FAILED = { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }

try {
  // ---- 1. The server, the fake Linear, and a project with three worktrees --------------------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: {
        ...process.env,
        ...homeEnv(serverHome),
        XDG_STATE_HOME: join(serverHome, '.local', 'state'),
        SHELL: '/bin/sh',
        // This server's own stub, in place of the not-signed-in one smokeGh.mjs gives every smoke
        TREK_SERVER_GH: ghStub,
        TREK_SERVER_PR_POLL_MS: '1000',
        TREK_SERVER_LINEAR_URL: linearUrl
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
  // The first gh check runs at start; a connection made once it answered lists prWatch.
  await until(() => existsSync(ghCalls) && readFileSync(ghCalls, 'utf8').includes('auth status'), true)
  await sleep(300)
  sdk = await connect(url, 'server-workflows-writes-smoke')
  check('the server offers workflow writes', sdk.welcome?.capabilities.includes('workflowWrites') ?? null, true)
  check('…and the PR watch (gh is signed in)', sdk.welcome?.capabilities.includes('prWatch') ?? null, true)
  check('…and workflow data (W5)', sdk.welcome?.capabilities.includes('workflowData') ?? null, true)
  const { projectId } = await sdk.request('project.create', { name: 'writes', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  await sdk.request('worktree.create', { projectId, repoId, branch: 'ops-y', createBranch: true })
  await sdk.request('branch.setTicket', { projectId, repoId, branch: 'feature-x', ticket: 'ENG-7' })
  await sdk.request('branch.setTicket', { projectId, repoId, branch: 'ops-y', ticket: 'OPS-3' })
  await sdk.request('branch.setPr', { projectId, repoId, branch: 'feature-x', pr: PR_URL })
  const worktrees = async () => (await project()).repositories[0].worktrees
  const idOf = async (branch) => (await worktrees()).find((w) => w.branch === branch).id
  const mainId = await idOf('main')
  const featureId = await idOf('feature-x')
  const opsId = await idOf('ops-y')
  const feature = async () => (await worktrees()).find((w) => w.id === featureId)
  const branchData = async (branch) => (await project()).repositories[0].branchData?.[branch] ?? null
  check('the tickets and the PR are linked', [(await branchData('feature-x'))?.ticket ?? null, (await branchData('ops-y'))?.ticket ?? null, (await branchData('feature-x'))?.pr ?? null], ['ENG-7', 'OPS-3', PR_URL])
  // A session on feature-x: a watched PR's event would queue a prompt on it; the review events must not.
  const session = await sdk.request('session.start', { projectId, worktreeId: featureId, title: 'Claude', cols: 120, rows: 30 })
  await until(launches, 1)

  // ---- 2. The status list: none without a key; with it, both teams' statuses, paged, folded, cached ------------

  const noKey = await sdk.request('workflow.ticketStatuses', { projectId })
  check('without a Linear key the status list says why', noKey, { unsupported: 'Linear has no API key: add it in Settings → Plugins → Linear' })
  check('…without asking Linear', linearRequests.length, 0)
  check('the key is accepted (checked with the fake Linear)', (await sdk.request('linear.setKey', { apiKey: LINEAR_KEY })).ok ?? null, true)
  const listed = await sdk.request('workflow.ticketStatuses', { projectId })
  const EXPECTED_STATUSES = [
    ['Backlog', 'backlog', ['ENG', 'OPS']],
    ['Todo', 'unstarted', ['ENG', 'OPS']],
    ['In Progress', 'started', ['ENG', 'OPS']],
    ['In Review', 'started', ['ENG']],
    ['Done', 'completed', ['ENG', 'OPS']],
    ['Canceled', 'canceled', ['ENG', 'OPS']]
  ]
  check('with it: every status name once, in kind order, with the teams that have it', (listed.statuses ?? []).map((s) => [s.name, s.kind ?? null, s.teams]), EXPECTED_STATUSES)
  check('…from the Linear provider, by its name', listed.provider ?? null, 'Linear')
  check('…read in both pages', statePages(), 2)
  await sdk.request('workflow.ticketStatuses', { projectId })
  check('asked again within a minute: the cached list, Linear not asked', statePages(), 2)

  // ---- 3. The workflows save; a templated status is a problem ---------------------------------------------

  const savedShip = await sdk.request('workflow.save', { projectId, workflow: shipDraft })
  const savedStatus = await sdk.request('workflow.save', { projectId, workflow: statusDraft('In Review') })
  const savedComment = await sdk.request('workflow.save', { projectId, workflow: commentDraft })
  check('the three hand-run workflows save with no problems', [savedShip.problems, savedStatus.problems, savedComment.problems], [[], [], []])
  const templated = await sdk.request('workflow.save', { projectId, workflow: { ...statusDraft('{{ worktree.branch }}'), name: 'Templated status' } })
  check("a status with {{ }} is a problem on the step's status field", templated.problems.some((p) => p.nodeId === 'status1' && p.field === 'status'), true)

  // ---- 4. Ship it on feature-x: the status, then the comment ----------------------------------------------

  const runOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
  const stepOf = async (runId, nodeId) => (await runOf(runId)).steps.find((s) => s.nodeId === nodeId) ?? null
  const start = async (workflowId, worktreeId) => (await sdk.request('workflow.run', { projectId, workflowId, worktreeId, inputs: {} })).runId
  const ended = (runId, status) => until(async () => (await runOf(runId)).status, status, 20_000)
  const historyOf = async (branch) => (await sdk.request('history.list', { projectId, repoId, branch })).events.filter((e) => e.kind === 'ticket.status' || e.kind === 'pr.comment')

  const shipRun = await start(savedShip.id, featureId)
  check('Ship it succeeds on feature-x', await ended(shipRun, 'succeeded'), 'succeeded')
  check('…Set ticket status says what it did', pick((await stepOf(shipRun, 'status1'))?.outputs, ['status', 'previous', 'changed']), { status: 'In Review', previous: 'In Progress', changed: true })
  check('…the fake Linear got one mutation: ENG-7 to ENG\'s In Review', linearMutations, [{ issue: 'ENG-7', stateId: 'eng-review' }])
  check("…and ENG-7 is In Review there", issueState('ENG-7'), 'In Review')
  check('…gh got one comment on the PR, the body on stdin, filled in from the status step', comments().map((c) => [c.args.join(' '), c.body]), [[`pr comment ${PR_URL} --body-file -`, 'Moved to In Review']])
  check("…Comment on PR's url is the comment's", (await stepOf(shipRun, 'comment1'))?.outputs?.url ?? null, COMMENT_URL)
  check("…and its step record doesn't keep the body", JSON.stringify((await stepOf(shipRun, 'comment1'))?.inputs ?? {}).includes('Moved to'), false)
  const reason = `workflow Ship it run ${shipRun}`
  check("feature-x's history: the status and the comment, by Trek, naming the run", (await historyOf('feature-x')).map((e) => [e.kind, e.actor.kind, e.reason ?? null]).sort(), [['pr.comment', 'trek', reason], ['ticket.status', 'trek', reason]])

  // ---- 5. Status only: no change; a team without the status; no ticket. Comment only: no PR ------------------

  const sameRun = await start(savedStatus.id, featureId)
  check('Status only on feature-x again succeeds', await ended(sameRun, 'succeeded'), 'succeeded')
  check('…and changes nothing', pick((await stepOf(sameRun, 'status1'))?.outputs, ['status', 'previous', 'changed']), { status: 'In Review', previous: 'In Review', changed: false })
  check('…no second mutation', linearMutations.length, 1)
  check('…and no second history line', (await historyOf('feature-x')).filter((e) => e.kind === 'ticket.status').length, 1)
  const opsRun = await start(savedStatus.id, opsId)
  check("on ops-y (OPS has no In Review) it fails", await ended(opsRun, 'failed'), 'failed')
  check('…saying so', (await stepOf(opsRun, 'status1'))?.error ?? null, 'OPS has no status named In Review')
  check("…and OPS-3 is untouched", [issueState('OPS-3'), linearMutations.length], ['Todo', 1])
  const mainRun = await start(savedStatus.id, mainId)
  check('on main (no ticket) it fails', await ended(mainRun, 'failed'), 'failed')
  check('…saying so', (await stepOf(mainRun, 'status1'))?.error ?? null, 'this worktree has no linked ticket')
  const noPrRun = await start(savedComment.id, mainId)
  check('Comment only on main (no PR) fails', await ended(noPrRun, 'failed'), 'failed')
  check('…saying so', (await stepOf(noPrRun, 'comment1'))?.error ?? null, 'this worktree has no linked pull request')
  check('…and gh got no second comment', comments().length, 1)
  check('no history on ops-y or main', [(await historyOf('ops-y')).length, (await historyOf('main')).length], [0, 0])

  // ---- 5b. W5: a step gates on its ticket's and PR's data; the PR trigger's Opened event --------------------------
  // No PR-triggered workflow is on yet, so nothing polls the PR: its only reads here are the steps' own.

  const runsOf = async (workflowId) => (await sdk.request('workflowRun.list', { projectId, workflowId })).runs
  const savedGate = await sdk.request('workflow.save', { projectId, workflow: gateDraft })
  check('Gate on data saves with no problems', savedGate.problems, [])
  pr({ checks: [CHECK_OK] })
  const [detailsBefore, viewerBefore, viewsBefore] = [detailRequests(), viewerIdRequests(), prViews().length]
  const gateRun = await start(savedGate.id, featureId)
  check('with passing checks, Gate on data succeeds on feature-x', await ended(gateRun, 'succeeded'), 'succeeded')
  check('…the If took its true port', (await stepOf(gateRun, 'if1'))?.port ?? null, 'true')
  check('…and the note has the ticket\'s title and the PR\'s number', await until(async () => (await branchData('feature-x'))?.note ?? null, 'Ready: Fix login (12)'), 'Ready: Fix login (12)')
  const ifReads = (await stepOf(gateRun, 'if1'))?.reads ?? {}
  check("…the If's step records when it read the ticket and the PR", [Object.keys(ifReads).sort(), typeof ifReads.ticket, typeof ifReads.pr], [['pr', 'ticket'], 'number', 'number'])
  check('…Linear got one details request and one viewer request (the note reused the run\'s reads)', [detailRequests() - detailsBefore, viewerIdRequests() - viewerBefore], [1, 1])
  check('…and gh one PR query', prViews().length - viewsBefore, 1)
  check('…its details request named ENG-7', linearRequests.filter((r) => r.query.includes('assignee')).at(-1)?.variables ?? null, { id: 'ENG-7' })

  pr({ checks: [CHECK_FAILED] })
  const failRun = await start(savedGate.id, featureId)
  check('with a failing check it fails', await ended(failRun, 'failed'), 'failed')
  check('…by the If\'s false port, at the failing End', [(await stepOf(failRun, 'if1'))?.port ?? null, (await runOf(failRun)).steps.at(-1)?.nodeId ?? null], ['false', 'notReady'])
  check('…the note is unchanged', (await branchData('feature-x'))?.note ?? null, 'Ready: Fix login (12)')
  check("…a new run reads the details again; the key's user is remembered", [detailRequests() - detailsBefore, viewerIdRequests() - viewerBefore], [2, 1])
  pr()

  // Opened: feature-x's PR was linked by branch.setPr in section 1 and no watch has read it since
  check("feature-x's PR is still marked for the opened event", (await branchData('feature-x'))?.prOpenPending ?? null, PR_URL)
  const savedOpened = await sdk.request('workflow.save', { projectId, workflow: openedDraft })
  check('the PR workflow on Opened saves with no problems', savedOpened.problems, [])
  check('turning it on: the next poll starts one run', await until(async () => (await runsOf(savedOpened.id)).length, 1, 20_000), 1)
  const openedRun = (await runsOf(savedOpened.id))[0]
  check('…started by the PR event, on feature-x', [openedRun.by, openedRun.test ?? null, openedRun.subject?.worktreeId ?? null], ['pr', null, featureId])
  check('…its trigger: opened, no checks, no comments', pick((await runOf(openedRun.id)).trigger, ['kind', 'by', 'test', 'event', 'checks', 'comments']), { kind: 'pr', by: 'pr', test: false, event: 'opened', checks: [], comments: 0 })
  check('…it succeeds and writes the note', [await ended(openedRun.id, 'succeeded'), await until(async () => (await branchData('feature-x'))?.note ?? null, 'Opened: opened')], ['succeeded', 'Opened: opened'])
  check('…and the mark is gone', [(await branchData('feature-x'))?.prOpenPending ?? null, (await branchData('feature-x'))?.prOpenPendingAt ?? null], [null, null])
  const polledOpen = prViews().length
  await until(() => prViews().length >= polledOpen + 2, true)
  check('two more polls start nothing more', (await runsOf(savedOpened.id)).length, 1)
  await sdk.request('branch.setPr', { projectId, repoId, branch: 'feature-x', pr: null })
  await sdk.request('branch.setPr', { projectId, repoId, branch: 'feature-x', pr: PR_URL })
  check('unlinking and linking the PR again starts one more', await until(async () => (await runsOf(savedOpened.id)).length, 2, 20_000), 2)
  check('…which succeeds', await ended((await runsOf(savedOpened.id))[0].id, 'succeeded'), 'succeeded')
  await sdk.request('workflow.delete', { projectId, workflowId: savedOpened.id })

  // ---- 6. The app: the palette, the cards, the inspector, the History page ------------------------------

  const env = { ...process.env, ...homeEnv(appHome), XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.TREK_SERVER_PR_POLL_MS
  delete env.TREK_SERVER_LINEAR_URL
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entry = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Remote', url: u, token: t }), [url, token])
  check("main's connection to the server is up", await until(async () => (await win.evaluate(() => window.api.appServers.links())).servers.find((s) => s.id === entry.id)?.status ?? null, 'connected'), 'connected')
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'writes', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check('the window lists the three worktrees', await until(() => rows.count(), 3), 3)
  check("the window's writes feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowWrites), true), true)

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

  await openEditor(savedShip.id)
  const actionKinds = () => panel.locator('.wf-palette-item.group-action').evaluateAll((els) => els.map((e) => e.dataset.kind))
  const writeKinds = async () => (await actionKinds()).filter((k) => k === 'action.setTicketStatus' || k === 'action.commentOnPr').sort()
  check("the palette's Actions offer Set ticket status and Comment on PR", await until(writeKinds, ['action.commentOnPr', 'action.setTicketStatus']), ['action.commentOnPr', 'action.setTicketStatus'])
  check("the status card's summary", await until(() => summary('status1'), 'Set ticket to In Review'), 'Set ticket to In Review')
  check("the comment card's summary: the body's first line", await until(() => summary('comment1'), COMMENT_BODY), COMMENT_BODY)
  check('the status step is selected in the inspector', await selectStep('status1'), 'status1')
  // Scoped by its class: aria-label "Status" is not unique in the app (the Tasks page has one too)
  const statusSelect = inspector.locator('.wf-ticket-status select')
  const optionValues = () => statusSelect.locator('option').evaluateAll((els) => els.map((e) => e.value)).catch(() => null)
  const NAMES = EXPECTED_STATUSES.map(([name]) => name)
  check('…its select lists the fake teams\' statuses', await until(optionValues, NAMES), NAMES)
  check('…with In Review chosen', await statusSelect.inputValue().catch(() => null), 'In Review')
  check('…marked as ENG only, the others as both teams', await statusSelect.locator('option').evaluateAll((els) => els.map((e) => [e.value, e.dataset.teams, e.textContent])).catch(() => null), [
    ['Backlog', 'ENG OPS', 'Backlog'],
    ['Todo', 'ENG OPS', 'Todo'],
    ['In Progress', 'ENG OPS', 'In Progress'],
    ['In Review', 'ENG', 'In Review (ENG)'],
    ['Done', 'ENG OPS', 'Done'],
    ['Canceled', 'ENG OPS', 'Canceled']
  ])
  check('the comment step is selected in the inspector', await selectStep('comment1'), 'comment1')
  // The ExpressionField labelled "Comment" (its <label> names the textarea)
  const commentField = inspector.locator('.wf-field:has(> label.wf-field-label:text-is("Comment")) textarea')
  check('…its Comment field holds the template', await commentField.inputValue().catch(() => null), COMMENT_BODY)

  // A stored name the list lacks stays selected, marked; the workflow still saves with no problem
  const renamed = await sdk.request('workflow.save', { projectId, workflow: { ...statusDraft('Ready for QA'), id: savedStatus.id } })
  check('a status name Linear lacks saves with no problem', renamed.problems, [])
  await openEditor(savedStatus.id)
  check('its step is selected in the inspector', await selectStep('status1'), 'status1')
  check('…the select keeps the stored name', await until(() => statusSelect.inputValue().catch(() => null), 'Ready for QA'), 'Ready for QA')
  check('…first, marked as not found in Linear (the plugin\'s name)', await until(() => statusSelect.locator('option').first().textContent().catch(() => null), 'Ready for QA (not found in Linear)'), 'Ready for QA (not found in Linear)')

  // The History page, at its default level (Changes)
  const historyRow = win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("History"))')
  await historyRow.click()
  const page = win.locator('.history-page')
  check('the History page opens', await until(() => page.isVisible(), true), true)
  const historyLine = async (kind) => {
    const row = page.locator(`.history-row[data-kind="${kind}"]`)
    return [await row.count(), (await row.first().locator('.history-text').textContent().catch(() => '')) ?? '', (await row.first().locator('.history-reason').textContent().catch(() => null)) ?? null]
  }
  const statusLine = await until(async () => (await historyLine('ticket.status'))[0], 1)
  check('it lists one ticket status line', statusLine, 1)
  const [, statusText, statusReason] = await historyLine('ticket.status')
  check('…which says the ticket was set to In Review (Task 7\'s words), naming the run', [statusText.includes('Set the ticket to In Review (was In Progress)'), statusReason], [true, reason])
  check('it lists one PR comment line', await until(async () => (await historyLine('pr.comment'))[0], 1), 1)
  const [, commentText, commentReason] = await historyLine('pr.comment')
  check('…which says it commented on the PR, with the comment, naming the run', [commentText.includes('Commented on the PR: Moved to In Review'), commentReason], [true, reason])

  // ---- 7. Approved, on a watched PR: a baseline, one run, then nothing; the watch says nothing ------------

  await sdk.request('branch.setPrWatch', { projectId, repoId, branch: 'feature-x', watch: true })
  check('the watch takes its baseline: no review decision', await until(async () => (await branchData('feature-x'))?.prWatch?.seen?.review ?? null, 'none'), 'none')
  const savedApproval = await sdk.request('workflow.save', { projectId, workflow: approvalDraft })
  check('the PR workflow on Approved saves with no problems', savedApproval.problems, [])
  await openEditor(savedApproval.id)
  check("its card's summary names the event", await until(async () => ((await summary('trigger')) ?? '').toLowerCase(), 'pr: approved'), 'pr: approved')
  check('its trigger is selected in the inspector', await selectStep('trigger'), 'trigger')
  const eventBoxes = inspector.locator('.wf-trigger-pr input[data-event]')
  check('…which offers every PR event, the review events included', await eventBoxes.evaluateAll((els) => els.map((e) => e.dataset.event)).catch(() => null), [...PR_TRIGGER_EVENTS])
  check('…Approved ticked, with its label, not marked as needing a newer server', [
    await inspector.locator('.wf-trigger-pr input[data-event="approved"]').isChecked().catch(() => null),
    ((await inspector.locator('.wf-trigger-pr label:has(input[data-event="approved"])').textContent().catch(() => '')) ?? '').trim(),
    await inspector.locator('.wf-trigger-pr .wf-needs-newer').count()
  ], [true, 'Approved', 0])
  // The watch's baseline was its first poll after setPrWatch (per PR); these are ordinary polls of an unchanged PR,
  // which reach the workflow but carry no event: neither starts anything
  const polled = prViews().length
  check('the PR is polled twice more with the workflow on', await until(() => prViews().length >= polled + 2, true), true)
  check('the unchanged polls start nothing', (await runsOf(savedApproval.id)).length, 0)

  const notesBefore = await app.evaluate(() => globalThis.__notes.length)
  pr({ reviewDecision: 'APPROVED' })
  check('the review decision turning Approved starts one run', await until(async () => (await runsOf(savedApproval.id)).length, 1, 20_000), 1)
  const approvedRun = (await runsOf(savedApproval.id))[0]
  check('…started by the PR event, on feature-x', [approvedRun.by, approvedRun.test ?? null, approvedRun.subject?.worktreeId ?? null], ['pr', null, featureId])
  check('…its trigger: approved', pick((await runOf(approvedRun.id)).trigger, ['kind', 'by', 'test', 'event']), { kind: 'pr', by: 'pr', test: false, event: 'approved' })
  check('…it succeeds and writes the note from the event', [await ended(approvedRun.id, 'succeeded'), await until(async () => (await branchData('feature-x'))?.note ?? null, 'Review: approved')], ['succeeded', 'Review: approved'])
  check('the watch notes the new decision', await until(async () => (await branchData('feature-x'))?.prWatch?.seen?.review ?? null, 'approved'), 'approved')
  // Two more polls of the same decision (counted, not a fixed wait)
  const polledAgain = prViews().length
  await until(() => prViews().length >= polledAgain + 2, true)
  check('the same decision, polled again, starts nothing more', (await runsOf(savedApproval.id)).length, 1)
  check('watched: no prompt queued on the session', (await feature()).sessions.find((s) => s.id === session.sessionId)?.queue ?? null, [])
  check('…no notice on the worktree', (await feature()).prNotice ?? null, null)
  check('…no PR notification', await app.evaluate((_electron, from) => globalThis.__notes.slice(from).filter((n) => String(n.title).startsWith('PR #12')).length, notesBefore), 0)
  check('…and the watch goes on', (await branchData('feature-x'))?.prWatch ? true : false, true)

  // ---- 7b. Read ticket: no worktree to start, then a worktree on the ticket's branch with the ticket's PR ----------
  // After section 7 on purpose: a fourth worktree would change the window's row count checked in section 6.

  check('the server offers Read ticket', sdk.welcome?.capabilities.includes('workflowReadTicket') ?? null, true)
  check("the window's Read ticket feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowReadTicket), true), true)
  const savedRead = await sdk.request('workflow.save', { projectId, workflow: readTicketDraft(repoId) })
  check('Read ticket saves with no problems', savedRead.problems, [])
  // Started by hand with no worktree (the runs above all name one) and the ticket as its input
  const startRead = async (ticket) => (await sdk.request('workflow.run', { projectId, workflowId: savedRead.id, worktreeId: null, inputs: { ticket } })).runId
  const READ_BRANCH = 'sam/eng-7-fix-login'
  const worktreesBefore = (await worktrees()).length
  const readRun = await startRead('ENG-7')
  check('Read ticket run succeeds', await ended(readRun, 'succeeded'), 'succeeded')
  check('Read ticket outputs', pick((await stepOf(readRun, 'read1'))?.outputs, ['branchName', 'pr', 'prCount', 'url']), { branchName: READ_BRANCH, pr: PR_URL, prCount: 2, url: 'https://linear.app/smoke/issue/ENG-7' })
  const readWorktree = (await worktrees()).find((w) => w.branch === READ_BRANCH)
  check("a worktree on the ticket's branch, with the ticket's PR linked", [(await worktrees()).length - worktreesBefore, readWorktree ? true : false, (await branchData(READ_BRANCH))?.pr ?? null], [1, true, PR_URL])
  await openEditor(savedRead.id)
  check('Read ticket in the palette', await until(async () => (await actionKinds()).includes('action.readTicket'), true), true)
  const missingRun = await startRead('ENG-404')
  check('a ticket the tracker lacks fails the run at Read ticket', [await ended(missingRun, 'failed'), (await stepOf(missingRun, 'read1'))?.error?.includes("Couldn't read ENG-404") ?? null], ['failed', true])

  // ---- 8. The end -----------------------------------------------------------------------------------------

  const ghLines = readFileSync(ghCalls, 'utf8').trim().split('\n')
  check('every gh call was the sign-in check, the PR query or the one comment', [...new Set(ghLines)].sort(), ['auth status --hostname github.com', `api graphql -f query=${PR_QUERY} -f owner=acme -f name=app -F number=12`, `pr comment ${PR_URL} --body-file -`].sort())
  check('every Linear request carried the key', [...new Set(linearRequests.map((r) => r.auth))], [LINEAR_KEY])
  check('…and made one status update in all', linearMutations.length, 1)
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
