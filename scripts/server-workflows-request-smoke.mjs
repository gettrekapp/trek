// scripts/server-workflows-request-smoke.mjs — a Request decision step: the run waits, the user is told, the user answers.
//
// Run: npm run smoke:server-workflows-request   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` with its own HOME; no agent, gh or network is used. The built app runs with
// a temp HOME and --user-data-dir. A workflow Run by hand → Request decision (approve / reject) → Set tag ×2
// is saved through the sdk and run on the main worktree three times:
//   1. answered in Runs, opened by clicking the OS notification (approve → In Review);
//   2. answered through the sdk (reject → Changes Needed); a second answer is refused;
//   3. cancelled from Runs.
// Then the open worktree's strip (WorktreeWorkflowStrip): a stepped run's gates answered there, Cancel run
// and Open run.
// Then the Request decision's time limit is set and emptied in the inspector (the timeout port comes and
// goes; an emptied field clears the limit when it loses focus).
// Checks: the palette item and the card's ports, the waiting run's question and options, the project's
// pendingDecisions, the sidebar Workflows badge, the worktree row's flag, one OS notification per
// decision (title and body) and its click opening the run, the notifications menu entry, the answer
// buttons (a double click sends once), "Answered on desktop" and the label picked, the card's result,
// the path taken, everything cleared after an answer or a cancel, no page errors.
//
// Not checked: the timeout path (no test clock; the shortest limit is a minute), and the notification
// held back while its run is on screen (whether the Playwright window counts as focused depends on the
// Mac; Task 7's shouldNotify unit tests cover it).
//
// Prints SERVER WORKFLOWS REQUEST SMOKE PASS (n checks) or SERVER WORKFLOWS REQUEST SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { closeApp } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'

const WATCHDOG_MS = 180_000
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

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const token = randomBytes(16).toString('base64url')
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-request-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })
const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

// No step starts an agent; Claude's command is a harmless stand-in in case anything ever tries
const fakeAgent = join(work, 'fake-agent.sh')
writeFileSync(fakeAgent, '#!/bin/sh\necho "FAKE_AGENT"\nexit 0\n', { mode: 0o755 })
const configPath = join(work, 'config.json')
writeFileSync(configPath, JSON.stringify({ tokenHash, repos: [{ id: 'app', name: 'app', path: repo }], llm: { providers: { claude: { command: fakeAgent } } } }))

// main's OS notifications are recorded, not shown; the smoke clicks one through __notes[i].n.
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
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(
    exitCode === 0
      ? `SERVER WORKFLOWS REQUEST SMOKE PASS (${checks.length} checks)`
      : `SERVER WORKFLOWS REQUEST SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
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
/** The error code a request fails with, or 'ok' */
const codeOf = (promise) => promise.then(() => 'ok', (e) => e?.code ?? String(e))

// ---- The workflow --------------------------------------------------------------------------------------

const WORKFLOW_NAME = 'Ship check'
const QUESTION = 'Ship {{ worktree.branch }}?'
const node = (id, kind, x, config = {}) => ({ id, kind, position: { x, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const draft = {
  name: WORKFLOW_NAME,
  enabled: true,
  inputs: [],
  nodes: [
    node('trigger', 'trigger.manual', 0),
    node('request1', 'decide.request', 280, {
      question: QUESTION,
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' }
      ]
    }),
    node('tag1', 'action.setTag', 560, { tag: 'In Review' }),
    node('tag2', 'action.setTag', 560, { tag: 'Changes Needed' }),
    node('end', 'logic.end', 840)
  ],
  edges: [edge('trigger', 'next', 'request1'), edge('request1', 'approve', 'tag1'), edge('request1', 'reject', 'tag2'), edge('tag1', 'next', 'end'), edge('tag2', 'next', 'end')],
  settings: { concurrency: 'skip' }
}

try {
  // ---- 1. The server, and a project on it ----------------------------------------------------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: { ...process.env, HOME: serverHome, XDG_STATE_HOME: join(serverHome, '.local', 'state'), SHELL: '/bin/sh' },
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
  sdk = await connect(url, 'server-workflows-request-smoke')
  check('the server offers Request decision', sdk.welcome?.capabilities.includes('workflowRequest') ?? null, true)
  const { projectId } = await sdk.request('project.create', { name: 'request', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const worktreeId = (await project()).repositories[0].worktrees[0].id

  // ---- 2. The workflow, saved through the sdk -------------------------------------------------------------

  const saved = await sdk.request('workflow.save', { projectId, workflow: draft })
  check('the workflow saves with no problems', saved.problems, [])
  const workflowId = saved.id
  const stored = async () => (await project()).workflows?.find((w) => w.id === workflowId) ?? null
  check('…and is on', (await stored())?.enabled ?? null, true)

  // ---- 2b. Approve each step: a run waits before each step; Run step, Run the rest, Stop run --------------
  // (Set note steps: they leave the worktree's tag alone, which the app section below expects untouched.)

  check('the server offers Approve each step', sdk.welcome?.capabilities.includes('workflowStepApproval') ?? null, true)
  const stepped = await sdk.request('workflow.save', {
    projectId,
    workflow: {
      name: 'Stepped', enabled: true, inputs: [], settings: { concurrency: 'parallel', stepApproval: true },
      nodes: [node('trigger', 'trigger.manual', 0), node('noteA', 'action.setNote', 280, { mode: 'append', note: 'A' }), node('noteB', 'action.setNote', 560, { mode: 'append', note: 'B' }), node('end', 'logic.end', 840)],
      edges: [edge('trigger', 'next', 'noteA'), edge('noteA', 'next', 'noteB'), edge('noteB', 'next', 'end')]
    }
  })
  check('the stepped workflow saves with no problems, its setting kept', [stepped.problems, (await project()).workflows.find((w) => w.id === stepped.id)?.settings.stepApproval], [[], true])
  const getRun = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
  const gateOf = async (runId) => { const r = await getRun(runId); return r.status === 'waiting' ? [r.steps.at(-1).nodeId, r.steps.length - 1, r.wait?.gate ?? false] : r.status }
  // A run needs the worktree's branch, which the server's first scan fills in a moment after project.create
  check('the server knows the worktree\'s branch', await until(async () => !!(await project()).repositories[0].worktrees[0].branch, true), true)
  const s1 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId })
  check('a stepped run waits before its first step', await until(() => gateOf(s1.runId), ['noteA', 1, true]), ['noteA', 1, true])
  check('...as a pending decision', ((await project()).pendingDecisions ?? []).map((d) => [d.runId, d.question]), [[s1.runId, 'Run step noteA (Set note)?']])
  check('Run step is accepted', await codeOf(sdk.request('workflowRun.answer', { projectId, runId: s1.runId, nodeId: 'noteA', step: 1, key: 'run' })), 'ok')
  check('...and it waits before the next', await until(() => gateOf(s1.runId), ['noteB', 2, true]), ['noteB', 2, true])
  check('Run the rest is accepted', await codeOf(sdk.request('workflowRun.answer', { projectId, runId: s1.runId, nodeId: 'noteB', step: 2, key: 'rest' })), 'ok')
  check('...and the run ends', await until(() => gateOf(s1.runId), 'succeeded'), 'succeeded')
  const s2 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId, stepApproval: false })
  check('a hand run can turn it off', await until(() => gateOf(s2.runId), 'succeeded'), 'succeeded')
  const s3 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId })
  await until(() => gateOf(s3.runId), ['noteA', 1, true])
  check('Stop run is accepted', await codeOf(sdk.request('workflowRun.answer', { projectId, runId: s3.runId, nodeId: 'noteA', step: 1, key: 'stop' })), 'ok')
  check('...and the run is cancelled', await until(() => gateOf(s3.runId), 'cancelled'), 'cancelled')
  check('nothing is pending afterwards', (await project()).pendingDecisions ?? null, null)

  // ---- 3. The app and the project's window -------------------------------------------------------------

  const env = { ...process.env, HOME: appHome, XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entry = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Remote', url: u, token: t }), [url, token])
  check("main's connection to the server is up", await until(async () => (await win.evaluate(() => window.api.appServers.links())).servers.find((s) => s.id === entry.id)?.status ?? null, 'connected'), 'connected')
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'request', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check('the window lists the worktree', await until(() => rows.count(), 1), 1)
  check("the window's Request decision feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowRequest), true), true)

  // ---- 4. The palette item and the card -----------------------------------------------------------------

  const navRow = win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("Workflows"))')
  const badge = navRow.locator('.sidebar-nav-badge.decision')
  const flag = rows.first().locator('button.wt-workflow-decision')
  await win.evaluate((id) => window.__store.getState().showWorkflow(id), workflowId)
  const panel = win.locator('.workflows-panel')
  check('the Workflows page opens on the workflow', await until(() => panel.isVisible(), true), true)
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
  const canvas = panel.locator('.wf-canvas')
  const inspector = panel.locator('.wf-inspector')
  const card = (id) => canvas.locator(`.wf-node[data-step="${id}"]`)
  const ports = () => card('request1').locator('.wf-node-port span').allTextContents()
  check('the palette offers Request decision in the Decide group', await until(() => panel.locator('.wf-palette-item.group-decide[data-kind="decide.request"]').count(), 1), 1)
  check('the card has a port per option, and no timeout', await until(ports, ['approve', 'reject']), ['approve', 'reject'])
  check("the card's summary", await until(() => card('request1').locator('.wf-node-summary').textContent().catch(() => null), 'Asks you · Ship {{ worktree.branch }}?'), 'Asks you · Ship {{ worktree.branch }}?')
  check('nothing is waiting yet: no badge, no flag', [await badge.count(), await flag.count()], [0, 0])

  // Off the Workflows page (a worktree row selects the worktree and closes the project page), so the
  // run is not on screen when it starts waiting
  await rows.first().click()
  check('(the worktree selected: the Workflows page is closed)', await until(() => panel.isVisible(), false), false)

  // ---- 5. Run 1: it waits, and the user is told ------------------------------------------------------------

  const NOTE_TITLE = `${WORKFLOW_NAME} needs a decision`
  const notes = () => app.evaluate((_electron, title) => globalThis.__notes.filter((n) => n.title === title).map(({ title, body }) => ({ title, body })), NOTE_TITLE)
  const runOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
  /** The index in run.steps of the step waiting for an answer (workflowRun.answer names it), or -1 */
  const waitingStep = async (runId) => (await runOf(runId)).steps.findLastIndex((s) => s.status === 'waiting')
  const answer = async (runId, nodeId, step, key) => codeOf(sdk.request('workflowRun.answer', { projectId, runId, nodeId, step, key }))
  const run1 = await sdk.request('workflow.run', { projectId, workflowId, worktreeId })
  check('run 1 waits', await until(async () => (await runOf(run1.runId)).status, 'waiting'), 'waiting')
  check('…on the request, with its question rendered and its options', (await runOf(run1.runId)).wait, {
    kind: 'decision',
    question: 'Ship main?',
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' }
    ]
  })
  const step1 = await waitingStep(run1.runId)
  const pending = async () => ((await project()).pendingDecisions ?? []).map((d) => [d.runId, d.workflowId, d.workflowName, d.nodeId, d.step, d.question, d.options.map((o) => o.key), d.worktreeId])
  const pending1 = [[run1.runId, workflowId, WORKFLOW_NAME, 'request1', step1, 'Ship main?', ['approve', 'reject'], worktreeId]]
  check('the project lists the pending decision', await until(pending, pending1), pending1)
  check('the sidebar Workflows row counts it', await until(() => badge.textContent().catch(() => null), '1'), '1')
  check('…titled', await badge.getAttribute('title').catch(() => null), '1 decision waiting')
  check('the worktree row flags it', await until(() => flag.textContent().catch(() => null), `Decision waiting: ${WORKFLOW_NAME}`), `Decision waiting: ${WORKFLOW_NAME}`)
  const firstNote = { title: NOTE_TITLE, body: 'request · Remote\nShip main?' }
  check('main raises one OS notification: title and body', await until(notes, [firstNote]), [firstNote])
  await sleep(2000)
  check('…and only one', (await notes()).length, 1)

  // The notifications menu lists it too
  await win.locator('.server-window .notif-bell').click()
  const notifItem = win.locator('.notif-menu .notif-item', { hasText: WORKFLOW_NAME })
  check('the notifications menu lists the decision', await until(() => notifItem.locator('.notif-question').textContent().catch(() => null), 'Ship main?'), 'Ship main?')
  check('…with no dismiss: it is answered on its run', await notifItem.locator('.clickable').count(), 0)
  await win.keyboard.press('Escape')
  check('(the menu closed)', await until(() => win.locator('.notif-menu').count(), 0), 0)

  // ---- 6. The notification's click opens the run; the user answers Approve -------------------------------

  await app.evaluate((_electron, title) => globalThis.__notes.filter((n) => n.title === title)[0].n.emit('click'), NOTE_TITLE)
  const runView = panel.locator('.workflow-run-view')
  check('clicking the notification opens the Workflows page on the run', await until(() => runView.isVisible(), true), true)
  check('…that run', await win.evaluate(() => window.__store.getState().workflowRunChosen), run1.runId)
  const head = () => panel.locator('.workflow-run-head strong').textContent().catch(() => null)
  check('…waiting', await until(head, 'Waiting'), 'Waiting')
  const request = runView.locator('.workflow-request')
  check('…with the question', await until(() => request.locator('.workflow-request-question').textContent().catch(() => null), 'Ship main?'), 'Ship main?')
  check('…and a button per option, in order', await until(() => request.locator('.workflow-request-options button').allTextContents(), ['Approve', 'Reject']), ['Approve', 'Reject'])
  check('…keyed by option', await request.locator('.workflow-request-option').evaluateAll((els) => els.map((e) => e.dataset.key)), ['approve', 'reject'])
  check('…and no time limit', await request.locator('.workflow-request-limit').count(), 0)
  // The answer box is on screen as the run opens: above the step records, with no scrolling of the side panel
  check('the answer box is in view without scrolling the side panel', await until(async () => {
    const body = panel.locator('.wf-run .wf-side-body')
    const [outer, box, scrolled] = [await body.boundingBox(), await request.boundingBox(), await body.evaluate((el) => el.scrollTop)]
    return !!outer && !!box && scrolled === 0 && box.y >= outer.y && box.y + box.height <= outer.y + outer.height
  }, true), true)
  // A double click sends one answer: a second would be refused ("Someone already answered this")
  await request.locator('.workflow-request-option[data-key="approve"]').dblclick()
  check('the run goes on and succeeds', await until(head, 'Succeeded'), 'Succeeded')
  const graph = panel.locator('.wf-run-graph')
  check('…the approve way: tag1, not tag2', [await until(() => graph.locator('.wf-node[data-step="tag1"].status-succeeded').count(), 1), await graph.locator('.wf-node[data-step="tag2"].status-succeeded').count()], [1, 0])
  check("the request's card shows the answer", await until(() => graph.locator('.wf-node[data-step="request1"] .wf-node-result').textContent().catch(() => null), 'approve'), 'approve')
  const record = panel.locator('.workflow-run-step[data-node="request1"]')
  check('the step says who answered', await until(() => record.locator('.workflow-request-answered').textContent().catch(() => null), 'Answered on desktop'), 'Answered on desktop')
  check('…and the label picked', await record.locator('.workflow-request-picked').textContent().catch(() => null), '“Approve”')
  check('the answer buttons are gone', await until(() => request.count(), 0), 0)
  check('the double click sent once: no refusal shown', await runView.locator('[role="alert"]').count(), 0)
  const done1 = await runOf(run1.runId)
  check('the outputs: approve, on desktop', done1.steps.find((s) => s.nodeId === 'request1')?.outputs ?? null, { answer: 'approve', answeredBy: 'desktop' })
  check('…one request step, one tag step', done1.steps.map((s) => s.nodeId), ['trigger', 'request1', 'tag1', 'end'])
  check("the run set the approve way's tag", await until(async () => (await project()).repositories[0].branchData?.main?.tag ?? null, 'In Review'), 'In Review')
  check('nothing is waiting: the badge, the flag and the list are clear', [await until(() => badge.count(), 0), await until(() => flag.count(), 0), (await project()).pendingDecisions ?? null], [0, 0, null])

  // ---- 7. Run 2: answered elsewhere; a second answer is refused -------------------------------------------

  const run2 = await sdk.request('workflow.run', { projectId, workflowId, worktreeId })
  check('run 2 waits', await until(async () => (await runOf(run2.runId)).status, 'waiting'), 'waiting')
  check('the badge counts it', await until(() => badge.textContent().catch(() => null), '1'), '1')
  // Read before its view opens (run 1's view is on screen, not run 2's), so suppression cannot race it
  check('main raises its notification', await until(async () => (await notes()).length, 2), 2)
  await win.evaluate(([id, runId]) => window.__store.getState().showWorkflow(id, runId), [workflowId, run2.runId])
  check('Runs shows its buttons', await until(() => request.locator('.workflow-request-options button').count(), 2), 2)
  const step2 = await waitingStep(run2.runId)
  check('an answer with a key that is not an option is refused', await answer(run2.runId, 'request1', step2, 'maybe'), 'BAD_REQUEST')
  check('an answer naming another step is refused', await answer(run2.runId, 'tag1', step2, 'reject'), 'CONFLICT')
  check('an answer naming an earlier step index is refused', await answer(run2.runId, 'request1', step2 - 1, 'reject'), 'CONFLICT')
  check('the sdk answers Reject', await answer(run2.runId, 'request1', step2, 'reject'), 'ok')
  check('…a second answer is refused: already answered', await answer(run2.runId, 'request1', step2, 'approve'), 'CONFLICT')
  check('Runs follows: succeeded, no buttons', [await until(head, 'Succeeded'), await until(() => request.count(), 0)], ['Succeeded', 0])
  check('…the reject way', [await until(() => graph.locator('.wf-node[data-step="tag2"].status-succeeded').count(), 1), await graph.locator('.wf-node[data-step="tag1"].status-succeeded').count()], [1, 0])
  check("…the card's result", await until(() => graph.locator('.wf-node[data-step="request1"] .wf-node-result').textContent().catch(() => null), 'reject'), 'reject')
  check("the run set the reject way's tag", await until(async () => (await project()).repositories[0].branchData?.main?.tag ?? null, 'Changes Needed'), 'Changes Needed')
  check('nothing is waiting again', [await until(() => badge.count(), 0), await until(() => flag.count(), 0), (await project()).pendingDecisions ?? null], [0, 0, null])

  // ---- 8. Run 3: cancelled; the cancel clears it -----------------------------------------------------------

  const run3 = await sdk.request('workflow.run', { projectId, workflowId, worktreeId })
  check('run 3 waits, and is counted and flagged', [await until(async () => (await runOf(run3.runId)).status, 'waiting'), await until(() => badge.textContent().catch(() => null), '1'), await until(() => flag.count(), 1)], ['waiting', '1', 1])
  // Its notification before its view opens, as for run 2
  check('main raises its notification', await until(async () => (await notes()).length, 3), 3)
  // The flag opens the run (Task 12)
  await flag.click()
  check('the flag opens Runs on run 3', await until(() => win.evaluate(() => window.__store.getState().workflowRunChosen), run3.runId), run3.runId)
  check('…waiting, with its buttons', [await until(head, 'Waiting'), await until(() => request.locator('.workflow-request-options button').count(), 2)], ['Waiting', 2])
  const step3 = await waitingStep(run3.runId)
  await panel.locator('.workflow-run-head button.workflow-cancel').click()
  check('Cancel run cancels it', await until(head, 'Cancelled'), 'Cancelled')
  check('the cancel clears the buttons, the badge, the flag and the list', [await until(() => request.count(), 0), await until(() => badge.count(), 0), await until(() => flag.count(), 0), await until(async () => (await project()).pendingDecisions ?? null, null)], [0, 0, 0, null])
  check('an answer after the cancel is refused', await answer(run3.runId, 'request1', step3, 'approve'), 'CONFLICT')
  await sleep(1000)
  check('one notification per decision, no more', (await notes()).length, 3)

  // ---- 8b. The open worktree's strip: a stepped run's gate answered there, Cancel run, Open run ----------

  await rows.first().click()
  check('(the worktree open: the Workflows page is closed)', await until(() => panel.isVisible(), false), false)
  const strip = win.locator('.server-window .detail .wt-workflow-strip')
  check('no run on the worktree: no strip', await strip.count(), 0)
  const s4 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId })
  const stripRun = (runId) => strip.locator(`.wt-workflow-run[data-run="${runId}"]`)
  const stripRequest = stripRun(s4.runId).locator('.workflow-request')
  check('the strip shows the run waiting at its gate: name, word, step', await until(() => stripRun(s4.runId).locator('.wt-workflow-run-line').innerText().then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => null), 'Stepped Waiting · Set note Open run Cancel run'), 'Stepped Waiting · Set note Open run Cancel run')
  check('…with the gate question', await until(() => stripRequest.locator('.workflow-request-question').textContent().catch(() => null), 'Run step noteA (Set note)?'), 'Run step noteA (Set note)?')
  check('…and its answers', await stripRequest.locator('.workflow-request-options button').allTextContents(), ['Run step', 'Run the rest', 'Stop run'])
  await stripRequest.locator('.workflow-request-option[data-key="run"]').click()
  check('Run step in the strip: the run waits at the next gate', await until(() => gateOf(s4.runId), ['noteB', 2, true]), ['noteB', 2, true])
  check('…and the strip asks about it', await until(() => stripRequest.locator('.workflow-request-question').textContent().catch(() => null), 'Run step noteB (Set note)?'), 'Run step noteB (Set note)?')
  await stripRequest.locator('.workflow-request-option[data-key="rest"]').click()
  check('Run the rest in the strip: the run succeeds', await until(() => gateOf(s4.runId), 'succeeded'), 'succeeded')
  check('…and the strip goes', await until(() => strip.count(), 0), 0)
  const s5 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId })
  check('a second run shows', await until(() => stripRun(s5.runId).count(), 1), 1)
  await stripRun(s5.runId).locator('button.wt-workflow-cancel').click()
  check('Cancel run in the strip cancels it', await until(() => gateOf(s5.runId), 'cancelled'), 'cancelled')
  check('…and the strip goes', await until(() => strip.count(), 0), 0)
  const s6 = await sdk.request('workflow.run', { projectId, workflowId: stepped.id, worktreeId })
  check('a third run shows', await until(() => stripRun(s6.runId).count(), 1), 1)
  await stripRun(s6.runId).locator('button.wt-workflow-open').click()
  check('Open run opens the Workflows page on that run', [await until(() => panel.isVisible(), true), await until(() => win.evaluate(() => window.__store.getState().workflowRunChosen), s6.runId)], [true, s6.runId])
  check('(the third run is cancelled through the sdk)', await codeOf(sdk.request('workflowRun.cancel', { projectId, runId: s6.runId })), 'ok')
  check('…nothing is pending afterwards', await until(async () => (await project()).pendingDecisions ?? null, null), null)

  // ---- 9. The time limit in the inspector: the timeout port comes and goes ----------------------------------

  await win.evaluate((id) => window.__store.getState().showWorkflow(id), workflowId)
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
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
  for (let i = 0; i < 3 && (await inspected()) !== 'request1'; i++) {
    await settle()
    await canvas.locator('.react-flow__controls-fitview').click()
    await settle()
    await card('request1').click()
    await until(inspected, 'request1', 3000)
  }
  check('the request is selected in the inspector', await inspected(), 'request1')
  const stepConfig = async () => (await stored())?.nodes.find((n) => n.id === 'request1')?.config ?? null
  const limit = inspector.getByLabel('Time limit (minutes, optional)')
  await limit.fill('5')
  check('a time limit is saved', await until(async () => (await stepConfig())?.timeoutMinutes ?? null, 5), 5)
  check('…and the card gains a timeout port', await until(ports, ['approve', 'reject', 'timeout']), ['approve', 'reject', 'timeout'])
  await limit.fill('')
  // An emptied field clears the limit when it loses focus
  await limit.press('Tab')
  check('emptied, the limit is removed from the config', await until(async () => 'timeoutMinutes' in ((await stepConfig()) ?? {}), false), false)
  check('…and the timeout port goes', await until(ports, ['approve', 'reject']), ['approve', 'reject'])

  check('no page errors', pageErrors, [])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
