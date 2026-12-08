// scripts/server-workflows-triggers-smoke.mjs — event triggers (W3a): a schedule, a PR event, a task start.
//
// Run: npm run smoke:server-workflows-triggers   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and:
//   - a clock file (TREK_SERVER_AUTOMATION_CLOCK_FILE, shared by automations and the workflow schedule)
//     that this script advances, ticking every second;
//   - TREK_SERVER_GH pointed at a signed-in stub gh whose `api graphql` answer is a file this script
//     rewrites, polled every second (TREK_SERVER_PR_POLL_MS);
//   - a lingering fake agent.
// No real gh, agent or network. The built app runs with a temp HOME and --user-data-dir, no Local
// server, and main's dialogs and notifications stubbed.
//
// Three workflows are saved through the sdk:
//   - "Nightly checks": On a schedule (every 5 minutes, UTC, pinned to main) → Request decision →
//     Set tag (In Review). Its slots: 09:00 fires a run (it waits on the decision); 09:05 is refused, since that
//     run is still active (concurrency skip), and becomes the last trigger problem; 09:10…11:00 are
//     missed and offered in the missed-runs prompt, where Run all runs one (slot 11:00).
//   - "PR failed": On a PR event (checks failed) → Set note "PR {{ trigger.event }}". The linked,
//     unwatched PR of feature-x fails its checks: one run, with no prompt, no notice, no notification
//     and no watch. Then a hand run with a test event from the Run dialog, on main.
//   - "Task kickoff": When a task starts → Set note "Task: {{ task.title }}". Started from the
//     Tasks page's "Start with workflow…": a new worktree, the run on it, no agent session; the task's
//     Started line names the workflow.
// Also checked: the capability and the window's feature, the palette's Triggers group, the trigger
// cards' summaries, the cron read-out and the pin, the missed-runs row's words, the workflow settings' next run and trigger problem, the run rows'
// "started by" text, PR polling only while a PR-triggered workflow is on, every gh call, no page
// errors, no error dialogs, no token in the renderer.
//
// Prints SERVER WORKFLOWS TRIGGERS SMOKE PASS (n checks) or SERVER WORKFLOWS TRIGGERS SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-triggers-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const PR_URL = 'https://github.com/acme/app/pull/12'
const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

// The clock both schedulers read (ms since the epoch); T0 is Monday 2026-01-05 08:59 UTC.
const clockFile = join(work, 'clock')
const T0 = Date.UTC(2026, 0, 5, 8, 59)
// Written aside then renamed in, so the server never reads a half-written (empty) clock and falls back to the real time
const setClock = (ms) => {
  writeFileSync(`${clockFile}.tmp`, String(ms))
  renameSync(`${clockFile}.tmp`, clockFile)
}
setClock(T0)

// gh: `auth status` while the marker exists; `api graphql` answers with gh-pr.json. A Node script
// (writeFakeAgent): its sh launcher is TREK_SERVER_GH on macOS and Linux; on Windows the script itself.
const stubs = join(work, 'stubs')
mkdirSync(stubs)
const signedIn = join(work, 'gh-signed-in')
const prJson = join(work, 'gh-pr.json')
const ghCalls = join(work, 'gh-calls')
const ghLauncher = writeFakeAgent(
  stubs,
  'gh',
  [
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(ghCalls)}, args.join(' ') + '\\n')`,
    'process.exitCode = 1',
    "if (args[0] === 'auth') {",
    `  if (existsSync(${JSON.stringify(signedIn)})) process.exitCode = 0`,
    "  else process.stderr.write('You are not logged into any GitHub hosts.\\n')",
    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
    `  if (existsSync(${JSON.stringify(prJson)})) {`,
    `    process.stdout.write(readFileSync(${JSON.stringify(prJson)}))`,
    '    process.exitCode = 0',
    "  } else process.stderr.write('HTTP 401: Bad credentials\\n')",
    '}'
  ].join('\n')
)
const ghStub = process.platform === 'win32' ? join(stubs, 'gh.mjs') : ghLauncher
writeFileSync(signedIn, '')
// The answer to PR_QUERY, from the flat fields the steps vary (as in server-prwatch-smoke.mjs).
const pr = (overrides = {}) => {
  const o = { number: 12, state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'aaa', author: { login: 'me' }, statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' }], reviews: [], comments: [], ...overrides }
  const pullRequest = {
    number: o.number,
    state: o.state,
    mergeable: o.mergeable,
    headRefOid: o.headRefOid,
    author: o.author,
    reviews: { nodes: o.reviews },
    comments: { nodes: o.comments },
    commits: { nodes: [{ commit: { statusCheckRollup: o.statusCheckRollup.length > 0 ? { contexts: { nodes: o.statusCheckRollup } } : null } }] }
  }
  writeFileSync(prJson, JSON.stringify({ data: { viewer: { login: 'agent' }, repository: { pullRequest } } }))
}
pr()
const prViews = () => (existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8').trim().split('\n').filter((l) => l.startsWith('api graphql')) : [])

const agentPids = join(work, 'agent-pids')
const fakeAgent = writeFakeAgent(work, 'fake-agent', lingeringAgent({ pidFile: agentPids, print: ["'FAKE_AGENT'"] }))
/** How many times the fake agent was launched */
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
  // Only the pids the fake agent wrote down, and only while they still run its script
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(
    exitCode === 0
      ? `SERVER WORKFLOWS TRIGGERS SMOKE PASS (${checks.length} checks)`
      : `SERVER WORKFLOWS TRIGGERS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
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
const SCHEDULE_NAME = 'Nightly checks'
const PR_NAME = 'PR failed'
const TASK_NAME = 'Task kickoff'
/** repoId: the project's repository id (known once the project exists) */
const scheduleDraft = (repoId) => ({
  name: SCHEDULE_NAME,
  enabled: true,
  inputs: [],
  nodes: [
    node('trigger', 'trigger.schedule', 0, { cron: '*/5 * * * *', timeZone: 'UTC', worktree: { repoId, branch: 'main' } }),
    node('request1', 'decide.request', 280, {
      question: 'Go on with {{ worktree.branch }}?',
      options: [
        { key: 'go', label: 'Go' },
        { key: 'stop', label: 'Stop' }
      ]
    }),
    node('tag1', 'action.setTag', 560, { tag: 'In Review' }),
    node('end', 'logic.end', 840)
  ],
  edges: [edge('trigger', 'next', 'request1'), edge('request1', 'go', 'tag1'), edge('request1', 'stop', 'end'), edge('tag1', 'next', 'end')],
  settings: { concurrency: 'skip' }
})
const prDraft = {
  name: PR_NAME,
  enabled: true,
  inputs: [],
  nodes: [node('trigger', 'trigger.pr', 0, { events: ['checksFailed'] }), node('note1', 'action.setNote', 280, { note: 'PR {{ trigger.event }}', mode: 'replace' }), node('end', 'logic.end', 560)],
  edges: [edge('trigger', 'next', 'note1'), edge('note1', 'next', 'end')],
  settings: { concurrency: 'skip' }
}
const taskDraft = {
  name: TASK_NAME,
  enabled: true,
  inputs: [],
  nodes: [node('trigger', 'trigger.task', 0), node('note1', 'action.setNote', 280, { note: 'Task: {{ task.title }}', mode: 'replace' }), node('end', 'logic.end', 560)],
  edges: [edge('trigger', 'next', 'note1'), edge('note1', 'next', 'end')],
  settings: { concurrency: 'skip' }
}
const RUN_TRIGGER_KEYS = { schedule: ['kind', 'by', 'test', 'slot'], pr: ['kind', 'by', 'test', 'event', 'checks', 'comments'], task: ['kind', 'by', 'test', 'task'] }

try {
  // ---- 1. The server, with a stub gh signed in, and a project on it --------------------------------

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
        TREK_SERVER_AUTOMATION_TICK_MS: '1000',
        TREK_SERVER_AUTOMATION_CLOCK_FILE: clockFile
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
  sdk = await connect(url, 'server-workflows-triggers-smoke')
  check('the server offers event triggers', sdk.welcome?.capabilities.includes('workflowTriggers') ?? null, true)
  check('…and the PR watch (gh is signed in)', sdk.welcome?.capabilities.includes('prWatch') ?? null, true)
  const { projectId } = await sdk.request('project.create', { name: 'triggers', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  await sdk.request('branch.setPr', { projectId, repoId, branch: 'feature-x', pr: PR_URL })
  const worktrees = async () => (await project()).repositories[0].worktrees
  const mainId = (await worktrees()).find((w) => w.branch === 'main').id
  const featureId = (await worktrees()).find((w) => w.branch === 'feature-x').id
  const feature = async () => (await worktrees()).find((w) => w.id === featureId)
  const branchData = async (branch) => (await project()).repositories[0].branchData?.[branch] ?? null
  // A session on feature-x: a watched PR's failure would queue a prompt on it; an unwatched one must not.
  const session = await sdk.request('session.start', { projectId, worktreeId: featureId, title: 'Claude', cols: 120, rows: 30 })
  await until(launches, 1)

  // ---- 2. The workflows; PR polling waits for a PR-triggered one ------------------------------------------

  const errCode = (p) => p.then(() => 'ok', (e) => e?.code ?? String(e))
  const savedSchedule = await sdk.request('workflow.save', { projectId, workflow: scheduleDraft(repoId) })
  const savedTask = await sdk.request('workflow.save', { projectId, workflow: taskDraft })
  check('the schedule and task workflows save with no problems', [savedSchedule.problems, savedTask.problems], [[], []])
  const scheduleId = savedSchedule.id
  const taskWorkflowId = savedTask.id
  const stored = async (id) => (await project()).workflows?.find((w) => w.id === id) ?? null
  check('…and are on', [(await stored(scheduleId))?.enabled ?? null, (await stored(taskWorkflowId))?.enabled ?? null], [true, true])
  check('the schedule workflow says its next run: 09:00', (await stored(scheduleId))?.nextRunAt ?? null, Date.UTC(2026, 0, 5, 9, 0))
  check('a schedule more often than every 5 minutes is not turned on', await sdk.request('workflow.save', { projectId, workflow: { ...scheduleDraft(repoId), name: 'Too often', nodes: scheduleDraft(repoId).nodes.map((n) => (n.id === 'trigger' ? { ...n, config: { ...n.config, cron: '* * * * *' } } : n)) } }).then((r) => [r.problems.some((p) => p.field === 'cron'), r.id]).then(async ([has, id]) => [has, (await stored(id))?.enabled ?? null]), [true, false])
  await sleep(2500)
  check('no PR polling while no PR-triggered workflow is on', prViews().length, 0)
  const savedPr = await sdk.request('workflow.save', { projectId, workflow: prDraft })
  check('the PR workflow saves with no problems', savedPr.problems, [])
  const prWorkflowId = savedPr.id
  check("once it is on, feature-x's linked PR is polled though it isn't watched", await until(() => prViews().length >= 2, true), true)
  check('…with the PR query on the linked PR', [...new Set(prViews())], [`api graphql -f query=${PR_QUERY} -f owner=acme -f name=app -F number=12`])
  check('…and no watch is turned on', (await branchData('feature-x'))?.prWatch ?? null, null)

  // ---- 3. The app and the project's window ---------------------------------------------------------------

  const env = { ...process.env, ...homeEnv(appHome), XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.TREK_SERVER_PR_POLL_MS
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entry = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Remote', url: u, token: t }), [url, token])
  check("main's connection to the server is up", await until(async () => (await win.evaluate(() => window.api.appServers.links())).servers.find((s) => s.id === entry.id)?.status ?? null, 'connected'), 'connected')
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'triggers', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check('the window lists both worktrees', await until(() => rows.count(), 2), 2)
  check("the window's event-trigger feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowTriggers), true), true)

  // ---- 4. The palette, the trigger cards, the cron read-out -------------------------------------------------

  const panel = win.locator('.workflows-panel')
  const canvas = panel.locator('.wf-canvas')
  const inspector = panel.locator('.wf-inspector')
  const card = (id) => canvas.locator(`.wf-node[data-step="${id}"]`)
  const summary = (id) => card(id).locator('.wf-node-summary').textContent().catch(() => null)
  const openEditor = async (workflowId) => {
    await win.evaluate((id) => window.__store.getState().showWorkflow(id), workflowId)
    await until(() => panel.isVisible(), true)
    await panel.locator('.wf-mode button[data-mode="edit"]').click()
  }
  await openEditor(scheduleId)
  const triggerKinds = () => panel.locator('.wf-palette-item.group-trigger').evaluateAll((els) => els.map((e) => e.dataset.kind))
  const TRIGGER_KINDS = ['trigger.manual', 'trigger.schedule', 'trigger.pr', 'trigger.task', 'trigger.ticket']
  check("the palette's Triggers group offers all five triggers (the ticket trigger since W3c)", await until(triggerKinds, TRIGGER_KINDS), TRIGGER_KINDS)
  check("the schedule card's summary", await until(() => summary('trigger'), 'Every 5 minutes on main'), 'Every 5 minutes on main')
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
  for (let i = 0; i < 3 && (await inspected()) !== 'trigger'; i++) {
    await settle()
    await canvas.locator('.react-flow__controls-fitview').click()
    await settle()
    await card('trigger').click()
    await until(inspected, 'trigger', 3000)
  }
  check('the schedule trigger is selected in the inspector', await inspected(), 'trigger')
  check('…its cron field holds the cron', await inspector.locator('.wf-trigger-schedule input[aria-label="Schedule"]').inputValue().catch(() => null), '*/5 * * * *')
  check('…and reads it out', await until(() => inspector.locator('.wf-cron-text').textContent().catch(() => null), 'Every 5 minutes'), 'Every 5 minutes')
  // The pinned repository select has no aria-label of its own (its stable hook is the class)
  check('…and shows its pin: the repository and the branch', [await inspector.locator('select.wf-pin-repo').inputValue().catch(() => null), await inspector.locator('input[aria-label="Pinned branch"]').inputValue().catch(() => null)], [repoId, 'main'])
  check('…and offers Replace trigger with the other four kinds', await inspector.locator('select[aria-label="Replace trigger"] option').evaluateAll((els) => els.map((e) => e.value)).catch(() => null), ['', 'trigger.manual', 'trigger.pr', 'trigger.task', 'trigger.ticket'])
  await openEditor(prWorkflowId)
  check("the PR card's summary", await until(() => summary('trigger'), 'PR: checks failed'), 'PR: checks failed')
  await openEditor(taskWorkflowId)
  check("the task card's summary", await until(() => summary('trigger'), 'When a task starts'), 'When a task starts')

  // ---- 5. The schedule: 09:00 runs; 09:05 is skipped (a run is active) and becomes the trigger problem -----

  const runOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
  const runsOf = async (workflowId) => (await sdk.request('workflowRun.list', { projectId, workflowId })).runs
  setClock(Date.UTC(2026, 0, 5, 9, 0, 30))
  check('the 09:00 slot starts a run', await until(async () => (await runsOf(scheduleId)).length, 1), 1)
  const run1 = (await runsOf(scheduleId))[0]
  check('…started by the schedule, on the pinned worktree', [run1.by, run1.test ?? null, run1.subject?.worktreeId ?? null], ['schedule', null, mainId])
  check('…which waits on its decision', await until(async () => (await runOf(run1.id)).status, 'waiting'), 'waiting')
  check("…its trigger: the slot, not a test", pick((await runOf(run1.id)).trigger, RUN_TRIGGER_KEYS.schedule), { kind: 'schedule', by: 'schedule', test: false, slot: Date.UTC(2026, 0, 5, 9, 0) })
  check('no trigger problem yet', (await stored(scheduleId))?.lastTriggerProblem ?? null, null)
  setClock(Date.UTC(2026, 0, 5, 9, 5, 30))
  const problem = await until(async () => typeof (await stored(scheduleId))?.lastTriggerProblem?.text, 'string')
  check('the 09:05 slot, while that run waits, is refused and recorded as the trigger problem', problem, 'string')
  const problemText = (await stored(scheduleId)).lastTriggerProblem.text
  check('…with its time', typeof (await stored(scheduleId)).lastTriggerProblem.at, 'number')
  check('…and no second run', (await runsOf(scheduleId)).length, 1)
  check('the next run moves on: 09:10', (await stored(scheduleId))?.nextRunAt ?? null, Date.UTC(2026, 0, 5, 9, 10))

  // The workflow's settings (the side panel, no step selected): the next run and the problem, on the schedule workflow's page
  await win.evaluate((id) => window.__store.getState().showWorkflow(id), scheduleId)
  const nextRun = panel.locator('.wf-settings .wf-settings-meta').first()
  const problemLine = panel.locator('.workflow-trigger-problem')
  // The automations' date format, in the schedule's own time zone (UTC)
  check('the workflow settings say when it runs next', await until(async () => (await nextRun.isVisible()) && ((await nextRun.textContent().catch(() => '')) ?? '').endsWith(' · Next: 2026-01-05 09:10'), true), true)
  check('…and show the trigger problem', await until(async () => (await problemLine.isVisible()) && ((await problemLine.textContent().catch(() => '')) ?? '').includes(problemText), true), true)

  const waitingStep = async (runId) => (await runOf(runId)).steps.findLastIndex((s) => s.status === 'waiting')
  await sdk.request('workflowRun.answer', { projectId, runId: run1.id, nodeId: 'request1', step: await waitingStep(run1.id), key: 'go' })
  check('answered, the scheduled run goes on and succeeds', await until(async () => (await runOf(run1.id)).status, 'succeeded'), 'succeeded')
  check('…and tags the pinned worktree', await until(async () => (await branchData('main'))?.tag ?? null, 'In Review'), 'In Review')

  // ---- 6. Missed slots: the missed-runs prompt lists the workflow; Run all runs one --------------------------

  // Asleep two hours: 09:10 … 11:00 are late at 11:02:30 (23 slots; 09:05 was already taken, and refused)
  setClock(Date.UTC(2026, 0, 5, 11, 2, 30))
  const missed = { since: Date.UTC(2026, 0, 5, 9, 10), count: 23 }
  check('late slots are counted as missed, nothing started', [await until(async () => (await stored(scheduleId))?.missed ?? null, missed), (await runsOf(scheduleId)).length], [missed, 1])
  const modal = win.locator('.missed-runs-modal')
  const missedRow = modal.locator(`.missed-run[data-workflow="${scheduleId}"]`)
  check('the missed-runs prompt lists the workflow', await until(() => missedRow.count(), 1), 1)
  check('…under the title for workflows and automations alike', await modal.locator('h2').first().textContent().catch(() => null), 'Missed runs')
  // "<name> — workflow, missed N runs since …", in the schedule's time zone (UTC)
  const missedText = async () => [await missedRow.locator('.automation-name').textContent().catch(() => null), ((await missedRow.locator('.muted').textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim()]
  const missedWords = [SCHEDULE_NAME, '— workflow, missed 23 runs since 2026-01-05 09:10']
  check('…by name, as a workflow, with how many it missed and since when', await until(missedText, missedWords), missedWords)
  await modal.locator('button', { hasText: 'Run all' }).click()
  check('Run all runs it once and clears missed', await until(async () => (await stored(scheduleId))?.missed ?? null, null), null)
  check('the prompt closes', await until(() => modal.count(), 0), 0)
  check('…one new run', await until(async () => (await runsOf(scheduleId)).length, 2), 2)
  const run2 = (await runsOf(scheduleId))[0]
  check("…for the latest missed slot, started by the schedule", pick((await runOf(run2.id)).trigger, RUN_TRIGGER_KEYS.schedule), { kind: 'schedule', by: 'schedule', test: false, slot: Date.UTC(2026, 0, 5, 11, 0) })
  check('a successful start clears the trigger problem', await until(async () => (await stored(scheduleId))?.lastTriggerProblem ?? null, null), null)
  check('…and the settings drop it', await until(() => problemLine.count(), 0), 0)
  await until(async () => (await runOf(run2.id)).status, 'waiting')
  await sdk.request('workflowRun.cancel', { projectId, runId: run2.id })
  check('(the missed run, waiting on its decision, is cancelled)', await until(async () => (await runOf(run2.id)).status, 'cancelled'), 'cancelled')

  // Runs says who started them
  await panel.locator('.wf-mode button[data-mode="runs"]').click()
  const runBy = panel.locator('.workflow-runs .workflow-run-by')
  check("Runs: both started by its schedule", await until(() => runBy.allTextContents(), ['Started by its schedule', 'Started by its schedule']), ['Started by its schedule', 'Started by its schedule'])

  // Off: no next run
  await sdk.request('workflow.save', { projectId, workflow: { ...scheduleDraft(repoId), id: scheduleId, enabled: false } })
  check('turned off, it has no next run', await until(async () => (await stored(scheduleId))?.nextRunAt ?? null, null), null)
  check('…and its settings show none', await until(async () => ((await nextRun.textContent().catch(() => null)) ?? 'Next:').includes('Next:'), false), false)

  // ---- 7. A PR event on an unwatched PR: checks fail -------------------------------------------------------

  const notesBefore = await app.evaluate(() => globalThis.__notes.length)
  pr({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }] })
  check('failed checks start one PR run', await until(async () => (await runsOf(prWorkflowId)).length, 1, 20_000), 1)
  const prRun = (await runsOf(prWorkflowId))[0]
  check('…started by the PR event, on feature-x', [prRun.by, prRun.test ?? null, prRun.subject?.worktreeId ?? null], ['pr', null, featureId])
  check('…its trigger: checks failed, naming the failed check', pick((await runOf(prRun.id)).trigger, RUN_TRIGGER_KEYS.pr), { kind: 'pr', by: 'pr', test: false, event: 'checksFailed', checks: ['lint'], comments: 0 })
  check('…it succeeds and writes the note from the event', [await until(async () => (await runOf(prRun.id)).status, 'succeeded'), await until(async () => (await branchData('feature-x'))?.note ?? null, 'PR checksFailed')], ['succeeded', 'PR checksFailed'])
  await sleep(3000)
  check('the same failure, polled again, starts nothing more (the baseline moved)', (await runsOf(prWorkflowId)).length, 1)
  check('unwatched: no prompt queued on the session', (await feature()).sessions.find((s) => s.id === session.sessionId)?.queue ?? null, [])
  check('…no notice on the worktree', (await feature()).prNotice ?? null, null)
  check('…no PR notification', (await app.evaluate((_electron, from) => globalThis.__notes.slice(from).filter((n) => n.title.startsWith('PR #12')).length, notesBefore)), 0)
  check('…and still no watch', (await branchData('feature-x'))?.prWatch ?? null, null)

  // ---- 8. A hand run with a test event, from the Run dialog --------------------------------------------------

  await win.evaluate((id) => window.__store.getState().showWorkflow(id), prWorkflowId)
  await panel.locator('.wf-toolbar-run').click()
  const dialog = win.locator('.workflow-run-dialog')
  check('the Run dialog has a Test event section', await until(() => dialog.locator('.workflow-test-event').count(), 1), 1)
  // The test run goes on main, so its note can't be mistaken for the event run's on feature-x
  await dialog.locator(`select:has(option[value="${repo}"])`).selectOption(repo)
  check('…and its button reads Run test', await dialog.locator('button[type="submit"]').textContent(), 'Run test')
  await dialog.locator('button[type="submit"]').click()
  check('the dialog closes on the run', await until(() => dialog.count(), 0), 0)
  check('…a second PR run', await until(async () => (await runsOf(prWorkflowId)).length, 2), 2)
  const testRun = (await runsOf(prWorkflowId))[0]
  check('…a test run by the user, on main', [testRun.by, testRun.test ?? null, testRun.subject?.worktreeId ?? null], ['user', true, mainId])
  check('…with the prefilled sample event', pick((await runOf(testRun.id)).trigger, RUN_TRIGGER_KEYS.pr), { kind: 'pr', by: 'user', test: true, event: 'checksFailed', checks: ['build'], comments: 0 })
  check('…which runs the steps for real', await until(async () => (await branchData('main'))?.note ?? null, 'PR checksFailed'), 'PR checksFailed')
  check('the window opened the run', await until(() => win.evaluate(() => window.__store.getState().workflowRunChosen), testRun.id), testRun.id)
  await panel.locator('.workflow-run-view > button.link-button', { hasText: 'All runs' }).click()
  check('Runs: a test run by you, then the PR event', await until(() => runBy.allTextContents(), ['Started by you (test)', 'Started by a PR event']), ['Started by you (test)', 'Started by a PR event'])
  check('a test event with a field the trigger lacks is refused', await errCode(sdk.request('workflow.run', { projectId, workflowId: prWorkflowId, worktreeId: mainId, trigger: { event: 'checksFailed', checks: ['build'], comments: 0, slot: 1 } })), 'BAD_REQUEST')
  check("…and one with a PR event the trigger doesn't listen for", await errCode(sdk.request('workflow.run', { projectId, workflowId: prWorkflowId, worktreeId: mainId, trigger: { event: 'merged', checks: [], comments: 0 } })), 'BAD_REQUEST')

  // Off: polling stops
  await sdk.request('workflow.save', { projectId, workflow: { ...prDraft, id: prWorkflowId, enabled: false } })
  await sleep(1500)
  const polled = prViews().length
  await sleep(3000)
  check('with no PR-triggered workflow on, the unwatched PR is no longer polled', prViews().length, polled)

  // ---- 9. Start with workflow… on a task -------------------------------------------------------------------

  const { id: taskId } = await sdk.request('task.save', { projectId, task: { title: 'Fix the login bug', details: 'It 500s on submit.' } })
  const task = async () => (await project()).tasks?.find((t) => t.id === taskId)
  const launchesBefore = launches()
  const tasksRow = win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("Tasks"))')
  await tasksRow.click()
  const tasksPanel = win.locator('.tasks-panel')
  check('the Tasks page opens on the task', await until(() => tasksPanel.locator('.tasks-row .ld-row-main[aria-current="true"] .ld-row-name').textContent().catch(() => null), 'Fix the login bug'), 'Fix the login bug')
  // A button of its own in the task's actions, beside Start in new worktree (Task 13)
  const startWith = tasksPanel.locator('.tasks-actions button.task-start-workflow')
  check('the task offers Start with workflow…', await until(() => startWith.textContent().catch(() => null), 'Start with workflow…'), 'Start with workflow…')
  await startWith.click()
  const picker = tasksPanel.locator('.task-workflow-picker')
  check('the picker lists only the enabled task-triggered workflow', await until(() => picker.locator('button[data-workflow]').evaluateAll((els) => els.map((e) => e.dataset.workflow)), [taskWorkflowId]), [taskWorkflowId])
  await picker.locator(`button[data-workflow="${taskWorkflowId}"]`).click()
  const starts = async () => (await task())?.starts ?? []
  check('the task is started on task/fix-the-login-bug', await until(async () => (await starts()).map((s) => s.branch), ['task/fix-the-login-bug'], 20_000), ['task/fix-the-login-bug'])
  const start = (await starts())[0]
  const newWorktree = async () => (await worktrees()).find((w) => w.id === start.worktreeId) ?? null
  check('…its worktree exists', (await newWorktree())?.branch ?? null, 'task/fix-the-login-bug')
  check('…with no agent session', [start.sessionId ?? null, (await newWorktree())?.sessions.length ?? null], [null, 0])
  check('the workflow ran on it', await until(async () => (await runsOf(taskWorkflowId)).length, 1), 1)
  const taskRun = (await runsOf(taskWorkflowId))[0]
  check('…started by the task, on the new worktree', [taskRun.by, taskRun.test ?? null, taskRun.subject?.worktreeId ?? null], ['task', null, start.worktreeId])
  check("…its trigger carries the task", pick((await runOf(taskRun.id)).trigger, RUN_TRIGGER_KEYS.task), { kind: 'task', by: 'task', test: false, task: { id: taskId, title: 'Fix the login bug', description: 'It 500s on submit.', branch: 'task/fix-the-login-bug' } })
  check('…it succeeds and writes the note from the task', [await until(async () => (await runOf(taskRun.id)).status, 'succeeded'), await until(async () => (await branchData('task/fix-the-login-bug'))?.note ?? null, 'Task: Fix the login bug')], ['succeeded', 'Task: Fix the login bug'])
  check('the window opened the run', await until(() => win.evaluate(() => window.__store.getState().workflowRunChosen), taskRun.id), taskRun.id)
  check('…on the Workflows page', await until(() => panel.isVisible(), true), true)
  await sleep(1500)
  check('no agent was launched', launches(), launchesBefore)
  await panel.locator('.workflow-run-view > button.link-button', { hasText: 'All runs' }).click()
  check('Runs: started from a task', await until(() => runBy.allTextContents(), ['Started from a task']), ['Started from a task'])
  check('the window lists the new worktree', await until(() => rows.count(), 3), 3)
  // Back on the Tasks page: the task's Started line names the workflow instead of a session
  await tasksRow.click()
  const startedItem = tasksPanel.locator('.tasks-starts li').first()
  check("the task's Started line says which workflow it started with", await until(async () => ((await startedItem.textContent().catch(() => '')) ?? '').includes(` · with ${TASK_NAME}`), true), true)
  check('…and not that a session failed', ((await startedItem.textContent().catch(() => '')) ?? '').includes('the session did not start'), false)

  // ---- 10. The end -----------------------------------------------------------------------------------------

  const ghLines = readFileSync(ghCalls, 'utf8').trim().split('\n')
  check('every gh call was the sign-in check or the PR query on the linked PR', [...new Set(ghLines)].sort(), ['auth status --hostname github.com', `api graphql -f query=${PR_QUERY} -f owner=acme -f name=app -F number=12`].sort())
  const held = await win.evaluate(() => [JSON.stringify(window.__store.getState()), document.documentElement.outerHTML].join('\n'))
  check("the renderer's store and page never hold the server token", held.includes(token), false)
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
