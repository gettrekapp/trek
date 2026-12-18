// scripts/server-workflows-smoke.mjs — the Workflows page's canvas editor and a run, on a remote server.
//
// Run: npm run smoke:server-workflows   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and a fake agent (a sh script: it prints Claude's
// working marker, so a session settles as done, and keeps each line typed into it). No real Claude, gh,
// ElevenLabs or network. The built app runs with a temp HOME and --user-data-dir. Builds Manual → Run
// command → If → Set tag in the UI and runs it on the worktree.
// Checks: palette click and drag, quick-add, a drag-made connection, the inspector's "Goes to",
// autocomplete, an inline problem, the If builder, autosave, undo by key, notes and frames on the canvas (add, type,
// recolor, wrap steps, a frame dragged carries its step, kept by a save from elsewhere that leaves them out, not drawn on
// a run's canvas, the shared field look), a change from elsewhere shown live, a clash and Use theirs, the toolbar's switch, the run graph's colours and path, the tag set by
// the run, no page errors.
// W6a (Trek steps), saved and run through the server: Start agent with a session type (its first
// message and system prompt) → Run quick button in that agent's tab → Custom tags → Speak with no voice
// key (fails, On error continue) → End; and a save naming a missing quick button.
// W6b (Promote / Return from primary), saved and run through the server: Create worktree → Start agent → Promote → Run
// quick button in the moved session → Return from primary; a second run queued behind a first takes the main checkout
// after the first returns it; a run cancelled while holding it returns it automatically.
// W7a (Start agents), saved and run through the server: three fake agents in one Start agents step (one of a session type),
// a wait for all three, then Run quick button in one agent's tab.
// W7b (findings), saved and run through the server: Start agents → Request decision (holds the run while the smoke reports
// three findings over the MCP endpoint on the agents' behalf, as an agent's report_finding would) → If on the counts →
// Work through findings in a new fixer tab (two findings, most severe first) → back to Start agents → a second pass with
// no findings goes to End; report_finding from a session no workflow started, with a bad severity, and from an ended run,
// is refused.
// Session reuse: a two-pass loop with reuse prompts the same two agents again, then Close sessions closes them.
// W7c (Run quick button into an open Global tab), saved and run through the server: a Global quick button typed into the
// Global tab the user opened as "Claude" (found by its title) by a run with no worktree; a tab title no open tab has fails
// the step "no open Global tab named Nobody".
// W8 (review loops): steps.<id>.passes in the findings If, the report_finding note in the reviewers' first messages, and
// Create worktree on a branch that exists locally (checked out; a second run reuses it) or that nobody has (created).
// Workflow authoring (MCP), over the MCP endpoint: describe_workflow_steps, save_workflow of Run by hand → Run command → End
// with no positions or edge ids (stored off, laid out), the user turning it on, run_workflow running it to succeeded, and an
// update keeping it on.
//
// Run workflow (section 11), saved and run through the server: a parent Run workflow step starts "Child review" with an input from its
// worktree and waits; the child run is stamped started by the parent run and its command got the input; a workflow naming itself is
// refused (stored off); on the desktop the parent's run opens the child's ("Open the Child review run") and its head reads
// "Started by Hand off (workflow)".
// Stack slots (section 12; a stub stack.sh whose `up` is a sleep, a stub docker, TREK_STACK_REGISTRY in the temp dir; skipped on Windows):
// with maxRunningStacks 1, a run's Start stack takes the slot, a second run waits first in line (stackSlot), the first run
// ending stops its stack (a note) and the second takes the slot; a cancelled run stops the stack it started.
// Run handling (section 13), saved and run through the server: a Wait step paused (the run holds after it), Mark complete on
// the Wait, resumed; a Run command that fails, fixed in the workflow, then Run from here succeeds on version 2.
// Run handling in the window (section 14): Pause in the run view (Pausing after this step), a step's ⋯ menu Retry step… asked
// and confirmed (the old record greyed and tagged Set aside; the paused run held: "Paused by you at …"), Resume, Mark complete
// (one way out, sent at once), Mark complete… on a Request decision by its answers' labels, the run failing, a fix saved, and
// Run from here… asked with the saved version; the run succeeds, the graph ignores the set-aside failure, the notes name each
// hand action.
//
// Prints SERVER WORKFLOWS SMOKE PASS (n checks) or SERVER WORKFLOWS SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'

// TREK_SMOKE_SHOTS=<dir>: the page as it stands at a few points, for a look by eye. Off by default.
const SHOTS = process.env.TREK_SMOKE_SHOTS ?? null
const shot = async (win, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await win.screenshot({ path: join(SHOTS, `${name}.png`) })
}

// W6b's section 5 adds about 45 s (two promotes and returns, an agent settling, and a queued run that may wait for the
// engine's 10 s poll), W7a's section 6 about 15 s (three agents settling, a quick button), W7b's section 7 about 30 s (two
// passes of two agents, two findings fixed, a decision answered twice), 7b about 75 s (a 1-minute Wait between two passes),
// W7c's section 8 about 5 s (one Global tab, two short runs), and the Run workflow section 11 about 10 s (a child run waited
// for, two short saves, one run opened in the UI), and run handling's section 14 about 15 s, to the earlier sections' run, with room left for a slow machine
const WATCHDOG_MS = 590_000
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

const fakeAgent = join(work, 'fake-agent.sh')
const agentPids = join(work, 'agent-pids')
const agentArgs = join(work, 'agent-args')
const agentInput = join(work, 'agent-input')
// As Claude does while it works, it prints "esc to interrupt" on start and after each line typed into it (kept in
// agent-input), so the session settles as done (a workflow's Wait), then idles
writeFileSync(
  fakeAgent,
  `#!/bin/sh
echo $$ >> '${agentPids}'
printf '%s\\n' "$*" >> '${agentArgs}'
echo "FAKE_AGENT"
echo "esc to interrupt"
while IFS= read -r line; do
  printf '%s\\n' "$line" >> '${agentInput}'
  echo "esc to interrupt"
done
exec sleep 300
`,
  { mode: 0o755 }
)
// Stack slots: a stub docker first on the server's PATH (it prints nothing: no containers, so a stack reads `starting` while
// its `up` lives) and a stack registry in the temp dir, so no real docker or stack state is touched
const stubBin = join(work, 'stub-bin')
const stackRegistry = join(work, 'stack-registry')
mkdirSync(stubBin, { recursive: true })
mkdirSync(stackRegistry, { recursive: true })
writeFileSync(join(stubBin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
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
// main's OS notifications are recorded, not shown; the smoke clicks one through __notes[i].n.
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
  // The stub stacks' `up` processes (sleep 600), by the pid files the server wrote: only a pid whose command is that sleep
  const stacksDir = join(data, 'stacks')
  if (existsSync(stacksDir)) {
    for (const f of readdirSync(stacksDir).filter((n) => n.endsWith('.pid'))) {
      killIfOurs(Number(readFileSync(join(stacksDir, f), 'utf8')), (command) => command === 'sleep 600', 'a stub stack up')
    }
  }
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => command === 'sleep 300' || command.startsWith(`/bin/sh ${fakeAgent} `), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER WORKFLOWS SMOKE PASS (${checks.length} checks)` : `SERVER WORKFLOWS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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

try {
  // ---- 1. The server, with a stub gh signed in, and a project on it --------------------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: {
        ...process.env,
        HOME: serverHome,
        XDG_STATE_HOME: join(serverHome, '.local', 'state'),
        SHELL: '/bin/sh',
        PATH: `${stubBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
        TREK_STACK_REGISTRY: stackRegistry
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
  sdk = await connect(url, 'server-workflows-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'workflows', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  // ---- 2. The app, with the server saved, and the project's window ---------------------------------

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
    const { opened } = await window.api.openServerProject(id, pid, 'workflows', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check('the window lists the worktree', await until(() => rows.count(), 1), 1)

  // ---- 3. The Workflows page: a new workflow on the canvas --------------------------------------------
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  check("the window's workflows feature follows the capability", await until(() => win.evaluate(() => window.__features().workflows), true), true)
  await win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("Workflows"))').click()
  const panel = win.locator('.workflows-panel')
  check('the Workflows page opens', await until(() => panel.isVisible(), true), true)
  await panel.locator('.workflows-empty button:has-text("+ New workflow")').click()
  const stored = async () => (await project()).workflows?.[0] ?? null
  check('New saves a workflow', await until(async () => (await stored())?.name ?? null, 'New workflow'), 'New workflow')
  check('…off until it is turned on', (await stored())?.enabled ?? null, false)
  check('a new workflow opens in Edit', await until(() => panel.locator('.wf-mode button[data-mode="edit"]').getAttribute('aria-pressed'), 'true'), 'true')
  await shot(win, '1-new-workflow-settings')
  check('…on its settings, the name focused', await until(() => win.evaluate(() => document.activeElement?.closest('.wf-settings') !== null && document.activeElement?.tagName === 'INPUT'), true), true)
  check('the page has no tabs', await panel.locator('.settings-tab').count(), 0)
  const textBox = (l) => l.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const r = range.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }).catch(() => null)
  /** Whether a button's box and another element's text overlap (null when either is not on screen) */
  const overlap = async (a, b) => {
    const [x, y] = [await a.boundingBox(), await textBox(b)]
    return x && y ? x.x < y.x + y.width && y.x < x.x + x.width && x.y < y.y + y.height && y.y < x.y + x.height : null
  }
  check("the side panel's collapse button is clear of the settings title", await overlap(panel.locator('.wf-side-collapse'), panel.locator('.wf-settings .wf-inspector-title')), false)
  const canvas = panel.locator('.wf-edit .wf-canvas')
  const inspector = panel.locator('.wf-inspector')
  const card = (id) => canvas.locator(`.wf-node[data-step="${id}"]`)
  const stepConfig = async (id) => (await stored())?.nodes.find((n) => n.id === id)?.config ?? null
  const edgeTo = async (id) => (await stored())?.edges.find((e) => e.id === id)?.to.node ?? null
  // The canvas animates its view (to a new step, to all of them with Fit view): wait for it to end
  const viewport = () => canvas.locator('.react-flow__viewport').getAttribute('style')
  const settle = async () => {
    let last = null
    let now = await viewport()
    while (now !== last) {
      await sleep(300)
      ;[last, now] = [now, await viewport()]
    }
  }
  /** Fit view, as a user would when cards are out of the canvas's view */
  const fitView = async () => {
    await settle()
    await canvas.locator('.react-flow__controls-fitview').click()
    await settle()
  }
  /** Select a step by its card, with every card in view */
  const selectCard = async (id) => {
    await fitView()
    await card(id).click()
  }
  check('the canvas shows the trigger and End', await until(() => canvas.locator('.wf-node').count(), 2), 2)
  const canvasWidth = async () => Math.round((await canvas.boundingBox())?.width ?? 0)
  console.log(`     (the canvas is ${await canvasWidth()}px wide at the default window size)`)
  check('at the default window size the canvas is at least 400px wide', await until(async () => (await canvasWidth()) >= 400, true), true)

  // A palette click adds Run command in view, selected; its empty command is a problem, and the workflow stays off
  await panel.locator('.wf-palette-item[data-kind="action.shell"]').click()
  check('a palette click adds Run command', await until(() => card('shell1').count(), 1), 1)
  check('…selected in the inspector', await until(() => inspector.locator('.wf-inspector-title').textContent().catch(() => null), 'Run command'), 'Run command')
  check('…saved with its problem, and the workflow stays off', await until(async () => (await stored())?.enabled ?? null, false), false)
  check('…and the status pill counts them', await until(() => panel.locator('.wf-status').textContent().catch(() => null), '⚠ 1 problem, 1 warning'), '⚠ 1 problem, 1 warning')
  await panel.locator('.wf-status').click()
  check('…and its popover says it can’t run', await until(() => panel.locator('.wf-problems-line').textContent().catch(() => null), 'It can’t run until it is fixed.'), 'It can’t run until it is fixed.')
  check('…with no "turned off" notice, since it was never on', await panel.locator('.workflow-notice').count(), 0)
  check('the popover lists the problem', await until(async () => (await panel.locator('.wf-problem-item').allTextContents()).some((t) => t.includes('Command is empty')), true), true)
  await shot(win, '2-problems-popover')
  await win.keyboard.press('Escape')
  check('Esc closes the popover', await until(() => panel.locator('.wf-problems').count(), 0), 0)
  check("the side panel's collapse button is clear of Delete step", await overlap(panel.locator('.wf-side-collapse'), inspector.locator('.wf-inspector-delete')), false)
  // The ⋯ menu: Duplicate and Delete…; a click outside closes it
  await panel.locator('.wf-toolbar-more').click()
  check('⋯ opens the menu', await until(() => panel.locator('.wf-menu [data-action]').evaluateAll((els) => els.map((e) => e.getAttribute('data-action'))), ['duplicate', 'delete']), ['duplicate', 'delete'])
  await panel.locator('.wf-toolbar-name').click()
  check('…and a click outside closes it', await until(() => panel.locator('.wf-menu').count(), 0), 0)
  // A click on the canvas closes them too (the canvas keeps its mousedown from bubbling)
  const emptyCanvas = { position: { x: 30, y: 30 } }
  await panel.locator('.wf-status').click()
  check('the popover opens again', await until(() => panel.locator('.wf-problems').count(), 1), 1)
  await canvas.locator('.react-flow__pane').click(emptyCanvas)
  check('…and a click on the empty canvas closes it', await until(() => panel.locator('.wf-problems').count(), 0), 0)
  await panel.locator('.wf-toolbar-more').click()
  check('the menu opens again', await until(() => panel.locator('.wf-menu').count(), 1), 1)
  await canvas.locator('.react-flow__pane').click(emptyCanvas)
  check('…and a click on the empty canvas closes it too', await until(() => panel.locator('.wf-menu').count(), 0), 0)
  // Esc with the focus inside the menu hands it back to ⋯
  await panel.locator('.wf-toolbar-more').click()
  await panel.locator('.wf-menu [data-action="duplicate"]').focus()
  await win.keyboard.press('Escape')
  check('Esc closes the menu', await until(() => panel.locator('.wf-menu').count(), 0), 0)
  check('…and the focus is back on ⋯', await win.evaluate(() => document.activeElement?.classList.contains('wf-toolbar-more') ?? false), true)
  // A folded side panel unfolds for a step picked on the canvas and for a problem clicked, not for a deselect
  await panel.locator('.wf-side-collapse').click()
  check('the side panel folds', await until(() => panel.locator('.wf-side').count(), 0), 0)
  await card('shell1').click()
  check('a card clicked while it is folded unfolds it on the step', await until(() => inspector.locator('.wf-inspector-title').textContent().catch(() => null), 'Run command'), 'Run command')
  check('…the inspector visible', await inspector.isVisible(), true)
  await panel.locator('.wf-side-collapse').click()
  check('it folds again', await until(() => panel.locator('.wf-side').count(), 0), 0)
  await canvas.locator('.react-flow__pane').click(emptyCanvas)
  await sleep(300)
  check('a deselect leaves it folded', [await panel.locator('.wf-side').count(), await panel.locator('.wf-side-rail').count()], [0, 1])
  await panel.locator('.wf-status').click()
  await panel.locator('button.wf-problem-item', { hasText: 'Command is empty' }).click()
  check('a problem clicked while it is folded unfolds it on its step', await until(() => inspector.locator('.wf-inspector-title').textContent().catch(() => null), 'Run command'), 'Run command')
  check('…the inspector visible', await inspector.isVisible(), true)
  check('…and the layout remembers it unfolded', await win.evaluate(() => JSON.parse(localStorage.getItem('workflowLayout')).panelCollapsed), false)

  const command = inspector.getByLabel('Command', { exact: true })
  await command.fill('echo {{ work')
  check('the field has what was typed', await command.inputValue(), 'echo {{ work')
  check('typing {{ offers the properties in scope', await until(() => inspector.locator('.wf-complete li code').first().textContent().catch(() => null), 'worktree.id'), 'worktree.id')
  await command.press('Enter')
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())))
  check('Enter puts the property in and closes the hole', await command.inputValue(), 'echo {{ worktree.id }}')
  await command.fill('echo {{ nope.x }}')
  check('…and the next text', await command.inputValue(), 'echo {{ nope.x }}')
  check('a property not in scope is shown under the field', await until(() => inspector.locator('.wf-field-problems li').first().textContent().catch(() => null), 'unknown property nope — near {{ nope.x }}'), 'unknown property nope — near {{ nope.x }}')
  await command.fill('echo hello')
  check('…and the next', await command.inputValue(), 'echo hello')
  check('the command autosaves', await until(async () => (await stepConfig('shell1'))?.command ?? null, 'echo hello'), 'echo hello')

  // The trigger leads to it, chosen in the inspector
  await selectCard('trigger')
  // At the default window size the inspector beside the canvas is in view, without scrolling the page
  check('selecting a card scrolls nothing', await panel.evaluate((el) => el.scrollTop), 0)
  const inView = async () => {
    const box = await inspector.boundingBox()
    const [width, height] = await win.evaluate(() => [window.innerWidth, window.innerHeight])
    const campsiteTop = (await win.locator('.campsite').first().boundingBox())?.y ?? height
    return !!box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= Math.min(height, campsiteTop)
  }
  check('…and the inspector is all in view, above the campsite', await until(inView, true), true)
  await shot(win, '3-edit-step-selected')
  {
    const bottom = async (l) => Math.round(((b) => (b ? b.y + b.height : -1))(await l.boundingBox()))
    const campsiteTop = Math.round((await win.locator('.campsite').first().boundingBox())?.y ?? -1)
    console.log(`     (canvas ${await canvasWidth()}px wide; bottoms: canvas ${await bottom(canvas)}, inspector ${await bottom(inspector)}, side panel ${await bottom(panel.locator('.wf-side'))}, toolbar ${await bottom(panel.locator('.wf-toolbar'))}; campsite top ${campsiteTop}; page scrollTop ${await panel.evaluate((el) => el.scrollTop)})`)
  }
  // The side panel: its edge drags its width (remembered), it folds to a rail and comes back
  const side = panel.locator('.wf-side')
  const sideWidth = () => side.evaluate((el) => Math.round(el.getBoundingClientRect().width))
  const sideBefore = await sideWidth()
  const grip = await panel.locator('.wf-side-resize').boundingBox()
  await win.mouse.move(grip.x + grip.width / 2, grip.y + 80)
  await win.mouse.down()
  await win.mouse.move(grip.x + grip.width / 2 - 60, grip.y + 80, { steps: 4 })
  await win.mouse.up()
  check('dragging its edge widens the side panel', await until(async () => (await sideWidth()) - sideBefore >= 50, true), true)
  check('…and the width is remembered', await win.evaluate(() => JSON.parse(localStorage.getItem('workflowLayout')).width.edit > 320), true)
  await panel.locator('.wf-side-collapse').click()
  check('it folds to a rail', await until(() => panel.locator('.wf-side').count(), 0), 0)
  await panel.locator('.wf-side-rail').click()
  check('…and comes back', await until(() => inspector.isVisible(), true), true)
  // The workflow list folds too, giving the canvas its width
  const widthBefore = await canvasWidth()
  const workspaceWidth = async () => Math.round((await panel.locator('.wf-workspace').boundingBox())?.width ?? 0)
  const workspaceBefore = await workspaceWidth()
  await panel.locator('.wf-list-collapse').click()
  // At this window size that takes the workspace past 900px, so the palette moves from above the canvas to beside
  // it (170px): the workspace gains the list's width, the canvas what is left of it
  check('folding the list widens the workspace', await until(async () => (await workspaceWidth()) - workspaceBefore >= 200, true), true)
  check('…and the canvas', await until(async () => (await canvasWidth()) - widthBefore >= 100, true), true)
  console.log(`     (list folded: workspace ${workspaceBefore} → ${await workspaceWidth()}px, canvas ${widthBefore} → ${await canvasWidth()}px)`)
  await panel.locator('.wf-list-rail').click()
  check('…and the list comes back', await until(() => panel.locator('.workflows-list').isVisible(), true), true)
  await inspector.getByLabel('next goes to').selectOption('shell1')
  check('the inspector wires the trigger to it', await until(() => edgeTo('trigger-next'), 'shell1'), 'shell1')

  // A click on the empty canvas deselects: the workflow's settings come back, without taking the focus again
  await canvas.locator('.react-flow__pane').click({ position: { x: 30, y: 30 } })
  check('a click on the empty canvas shows the workflow settings', await until(() => panel.locator('.wf-settings').isVisible(), true), true)
  check('…and the name does not take the focus again', await win.evaluate(() => document.activeElement?.closest('.wf-settings') ?? null), null)
  // Quick-add an If with a double-click on the empty canvas, then connect Run command to it by dragging
  await canvas.locator('.react-flow__pane').dblclick({ position: { x: 30, y: 30 } })
  await panel.locator('.wf-quick-add input').fill('If')
  await panel.locator('.wf-quick-add input').press('Enter')
  check('quick-add adds an If', await until(() => card('if1').count(), 1), 1)
  // The view is on the If: Fit view shows Run command too
  await fitView()
  const handle = async (selector) => {
    const box = await canvas.locator(selector).boundingBox()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  const from = await handle('.react-flow__handle[data-nodeid="shell1"][data-handleid="next"]')
  const to = await handle('.react-flow__handle.target[data-nodeid="if1"]')
  await win.mouse.move(from.x, from.y)
  await win.mouse.down()
  await win.mouse.move(to.x, to.y, { steps: 12 })
  await win.mouse.up()
  check('dragging from a port to a step connects them', await until(() => edgeTo('shell1-next'), 'if1'), 'if1')

  // The If's condition from the builder
  await selectCard('if1')
  await inspector.getByRole('button', { name: '+ Add condition' }).click()
  await inspector.getByLabel('Condition 1 property').selectOption('steps.shell1.exitCode')
  await inspector.getByLabel('Condition 1 value').fill('0')
  check('the builder writes the condition', await until(async () => (await stepConfig('if1'))?.condition ?? null, 'steps.shell1.exitCode == 0'), 'steps.shell1.exitCode == 0')

  // Set tag dragged in from the palette
  // Near the pane's bottom-left: the palette wraps above the canvas at this width, so the pane's height
  // depends on how many palette items there are (W3c's ticket trigger added one).
  const paneBox = await canvas.locator('.react-flow__pane').boundingBox()
  await panel.locator('.wf-palette-item[data-kind="action.setTag"]').dragTo(canvas.locator('.react-flow__pane'), { targetPosition: { x: 60, y: Math.min(260, Math.round(paneBox.height) - 40) } })
  check('a palette item dropped on the canvas adds it', await until(() => card('tag1').count(), 1), 1)
  await selectCard('tag1')
  await inspector.getByLabel('Tag').selectOption('In Review')
  await inspector.getByLabel('next goes to').selectOption('end')
  await selectCard('if1')
  await inspector.getByLabel('true goes to').selectOption('tag1')
  await inspector.getByLabel('false goes to').selectOption('end')
  check('the graph is wired as built', await until(async () => [await edgeTo('if1-true'), await edgeTo('if1-false'), await edgeTo('tag1-next'), (await stepConfig('tag1'))?.tag ?? null], ['tag1', 'end', 'end', 'In Review']), ['tag1', 'end', 'end', 'In Review'])
  check('the status pill says there are no problems', await until(() => panel.locator('.wf-status').getAttribute('data-errors'), '0'), '0')

  // Undo by key: a Wait added, then taken back
  await panel.locator('.wf-palette-item[data-kind="logic.wait"]').click()
  check('a Wait is added', await until(() => card('wait1').count(), 1), 1)
  await canvas.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } })
  await win.keyboard.press(`${mod}+z`)
  check(`${mod}+Z takes it back`, await until(() => card('wait1').count(), 0), 0)
  check('…and that is saved too', await until(async () => (await stored())?.nodes.some((n) => n.id === 'wait1') ?? null, false), false)

  // The board: a note and a frame, stored with the workflow
  await fitView()
  const boardAdd = canvas.locator('.wf-board-add')
  await boardAdd.locator('button:has-text("+ Note")').click()
  const noteText = canvas.locator('textarea.wf-note-text')
  check('+ Note adds a note in edit', await until(() => noteText.count(), 1), 1)
  check('…its text focused', await until(() => win.evaluate(() => document.activeElement?.matches('textarea.wf-note-text') ?? false), true), true)
  await noteText.fill('Remember the review')
  await canvas.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } })
  check('…its text is saved', await until(async () => (await stored())?.notes?.[0]?.text ?? null, 'Remember the review'), 'Remember the review')
  check('…and a click on the canvas ends the edit', await until(() => noteText.count(), 0), 0)
  await canvas.locator('.wf-note').click()
  const swatch = canvas.locator('.wf-board-swatch[aria-label="Blue"]')
  check("a note clicked shows its toolbar, in the canvas's view", await until(async () => {
    const [b, c] = [await swatch.boundingBox(), await canvas.boundingBox()]
    return !!b && !!c && b.y >= c.y && b.x >= c.x && b.x + b.width <= c.x + c.width
  }, true), true)
  await swatch.click()
  check('…a swatch recolors it', await until(async () => (await stored())?.notes?.[0]?.color ?? null, 'blue'), 'blue')
  // Wrap two steps: select both with the modifier, then + Frame
  await canvas.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } })
  await fitView()
  await card('shell1').click()
  await card('if1').click({ modifiers: [mod] })
  check('…two steps selected', await until(() => canvas.locator('.react-flow__node.selected .wf-node').count(), 2), 2)
  await boardAdd.locator('button:has-text("+ Frame")').click()
  const label = canvas.locator('input.wf-frame-label')
  check('+ Frame with two steps selected adds a frame in edit', await until(() => label.count(), 1), 1)
  check('…its label focused', await until(() => win.evaluate(() => document.activeElement?.matches('input.wf-frame-label') ?? false), true), true)
  await label.fill('Checks')
  await win.keyboard.press('Enter')
  const frameStored = async () => (await stored())?.frames?.[0] ?? null
  check('…its label is saved', await until(async () => (await frameStored())?.label ?? null, 'Checks'), 'Checks')
  const w0 = await stored()
  const f0 = w0.frames[0]
  const inside = (id) => {
    const s = w0.nodes.find((n) => n.id === id).position
    return s.x > f0.position.x && s.y > f0.position.y && s.x < f0.position.x + f0.size.w && s.y < f0.position.y + f0.size.h
  }
  check('…it wraps the selected steps', [inside('shell1'), inside('if1')], [true, true])
  await shot(win, '7-board-note-frame')
  // Drag the frame by its head: the steps inside move with it, in one change
  await canvas.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } })
  const s0 = w0.nodes.find((n) => n.id === 'shell1').position
  const i0 = w0.nodes.find((n) => n.id === 'if1').position
  const v0 = w0.version
  const head = canvas.locator('.wf-frame-head')
  const hb = await head.boundingBox()
  await win.mouse.move(hb.x + 20, hb.y + hb.height / 2)
  await win.mouse.down()
  await win.mouse.move(hb.x + 80, hb.y + hb.height / 2 + 60, { steps: 8 })
  await win.mouse.up()
  const carried = async () => {
    const w = await stored()
    const f = w?.frames?.[0]
    const s = w?.nodes.find((n) => n.id === 'shell1')?.position
    const i = w?.nodes.find((n) => n.id === 'if1')?.position
    if (!f || !s || !i || f.position.x === f0.position.x) return false
    const [dx, dy] = [f.position.x - f0.position.x, f.position.y - f0.position.y]
    return s.x - s0.x === dx && s.y - s0.y === dy && i.x - i0.x === dx && i.y - i0.y === dy
  }
  check('dragging a frame moves the steps inside it', await until(carried, true), true)
  check('…in one save', (await stored())?.version ?? null, v0 + 1)
  // The note was added at the view's centre, fully inside the frame: it goes along. End lies only partly inside: it stays.
  {
    const w = await stored()
    const [dx, dy] = [w.frames[0].position.x - f0.position.x, w.frames[0].position.y - f0.position.y]
    const n = w.notes[0].position
    check('…so does the note fully inside it', [n.x - w0.notes[0].position.x, n.y - w0.notes[0].position.y], [dx, dy])
    check('…and a step only partly inside it stays', w.nodes.find((x) => x.id === 'end').position, w0.nodes.find((x) => x.id === 'end').position)
  }
  await win.keyboard.press(`${mod}+z`)
  check('…and one undo puts the frame and its steps back', await until(async () => {
    const w = await stored()
    return [w?.frames?.[0]?.position ?? null, w?.nodes.find((n) => n.id === 'shell1')?.position ?? null]
  }, [f0.position, s0]), [f0.position, s0])
  // A step inside the frame selected first, then the frame grabbed by its head: React Flow drags only the
  // frame (it wasn't selected), so the step must still be carried
  await card('shell1').click()
  check('a step inside the frame is selected', await until(() => canvas.locator('.react-flow__node.selected .wf-node[data-step="shell1"]').count(), 1), 1)
  {
    const v1 = (await stored()).version
    const hb2 = await head.boundingBox()
    await win.mouse.move(hb2.x + 20, hb2.y + hb2.height / 2)
    await win.mouse.down()
    await win.mouse.move(hb2.x + 80, hb2.y + hb2.height / 2 + 60, { steps: 8 })
    await win.mouse.up()
    check('…dragging the frame then still moves it and both steps inside', await until(carried, true), true)
    check('…in one save', (await stored())?.version ?? null, v1 + 1)
    await win.keyboard.press(`${mod}+z`)
    check('…and one undo puts them back', await until(async () => {
      const w = await stored()
      return [w?.frames?.[0]?.position ?? null, w?.nodes.find((n) => n.id === 'shell1')?.position ?? null]
    }, [f0.position, s0]), [f0.position, s0])
  }
  // Backspace while typing in a note edits the text, never deletes the note
  await canvas.locator('.wf-note .wf-note-text').dblclick()
  check('a double-click on a note edits its text', await until(() => noteText.count(), 1), 1)
  await noteText.press('End')
  await noteText.press('Backspace')
  check('Backspace in a note edits its text', await until(async () => (await stored())?.notes?.[0]?.text ?? null, 'Remember the revie'), 'Remember the revie')
  check('…and the note stays', [await canvas.locator('.wf-note').count(), (await stored())?.notes?.length ?? 0], [1, 1])
  await win.keyboard.press('Escape')
  check('Esc ends the edit', await until(() => noteText.count(), 0), 0)
  // The step form's fields have the page's field look; the autocomplete list sits under its field
  await selectCard('shell1')
  check("the step form's fields have the settings panel's look", await inspector.locator('input[type="text"]').first().evaluate((el) => getComputedStyle(el).height), '28px')
  check("…a textarea keeps its own padding (the Command field)", await command.evaluate((el) => [el.tagName, getComputedStyle(el).paddingTop]), ['TEXTAREA', '7px'])
  check('…and an expression field (.wf-expr.mono) is monospace', await command.evaluate((el) => el.matches('.wf-expr.mono') && /monospace/.test(getComputedStyle(el).fontFamily)), true)
  await command.fill('echo {{ work')
  check('…and the autocomplete list sits right under its field', await until(async () => {
    const [f, l] = [await command.boundingBox(), await inspector.locator('.wf-complete').boundingBox()]
    return !!f && !!l && Math.abs(l.y - (f.y + f.height)) <= 6 && Math.abs(l.x - f.x) <= 6
  }, true), true)
  await shot(win, '8-step-form-fields')
  await command.press('Escape')
  await command.fill('echo hello')
  check('…and the command is back', await until(async () => (await stepConfig('shell1'))?.command ?? null, 'echo hello'), 'echo hello')

  // A change from elsewhere shows at once; one that clashes with an unsaved edit asks
  const saveElsewhere = async (outcome) => {
    const w = await stored()
    const draft = { id: w.id, name: w.name, enabled: w.enabled, inputs: w.inputs, nodes: w.nodes.map((n) => (n.id === 'end' ? { ...n, config: outcome ? { outcome } : {} } : n)), edges: w.edges, settings: w.settings }
    await sdk.request('workflow.save', { projectId, workflow: draft, expectedVersion: w.version })
  }
  await saveElsewhere('failed')
  check('a change from elsewhere shows on the canvas', await until(() => card('end').locator('.wf-node-summary').textContent(), 'Ends the run as failed'), 'Ends the run as failed')
  check('…a save that leaves the board out keeps it', await until(async () => { const w = await stored(); return [w?.notes?.length ?? 0, w?.frames?.length ?? 0] }, [1, 1]), [1, 1])
  check('…and the canvas still shows it', [await canvas.locator('.wf-note').count(), await canvas.locator('.wf-frame').count()], [1, 1])
  await selectCard('shell1')
  await command.fill('echo mine')
  check('the field has the edit', await command.inputValue(), 'echo mine')
  await saveElsewhere(null)
  check('an unsaved edit and a change elsewhere: the editor asks', await until(() => panel.locator('.wf-clash').count(), 1), 1)
  await panel.locator('.wf-clash button:has-text("Use theirs")').click()
  check('Use theirs shows their steps', await until(() => card('end').locator('.wf-node-summary').textContent(), 'Ends the run'), 'Ends the run')
  check('…and drops the edit', await until(() => command.inputValue(), 'echo hello'), 'echo hello')

  // Turned on with the toolbar's switch, then run on the worktree
  await panel.locator('.wf-toolbar .plugin-switch').click()
  check('the toolbar switch enables it', await until(async () => (await stored())?.enabled ?? null, true), true)
  await panel.locator('.wf-toolbar-run').click()
  const dialog = win.locator('.workflow-run-dialog')
  check('Run opens the dialog', await until(() => dialog.isVisible(), true), true)
  await dialog.locator('.workflow-run-footer button[type="submit"]').click()
  const graph = panel.locator('.wf-run-graph')
  check('the run view shows its graph', await until(() => graph.isVisible(), true), true)
  check('every step on its path succeeded', await until(() => graph.locator('.wf-node.status-succeeded').count(), 5, 30_000), 5)
  check("the run's canvas draws no notes or frames", await graph.locator('.wf-note, .wf-frame').count(), 0)
  check('the path it took is highlighted, the way it did not take is not', await until(() => graph.locator('.react-flow__edge.taken').count(), 4), 4)
  check('the run succeeded', await until(() => panel.locator('.workflow-run-head strong').textContent().catch(() => null), 'Succeeded'), 'Succeeded')
  await shot(win, '4-runs-mode')
  check("the command's output is in its record", await until(async () => (await panel.locator('.workflow-run-step[data-node="shell1"]').textContent()).includes('hello'), true), true)
  check("the run set the worktree's tag", await until(async () => (await project()).repositories[0].branchData?.main?.tag ?? null, 'In Review'), 'In Review')

  // Runs mode: the run is drawn on the canvas, its list and detail are in the side panel
  check('the run canvas fills the height above the campsite', await until(async () => {
    const box = await graph.boundingBox()
    const campsiteTop = (await win.locator('.campsite').first().boundingBox())?.y ?? Infinity
    return !!box && box.height >= 300 && box.y + box.height <= campsiteTop
  }, true), true)
  check('…labelled as a read-only run', await until(async () => ((await panel.locator('.wf-run-label').textContent().catch(() => '')) ?? '').endsWith('· read-only'), true), true)
  check('the run list shows it, selected', await until(() => panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').count(), 1), 1)
  check('a card on the run canvas cannot be dragged', await graph.locator('.wf-node[data-step="shell1"]').evaluate((el) => el.closest('.react-flow__node')?.classList.contains('draggable') ?? false), false)
  // The run canvas and the side panel share the workspace's width; the panel's collapse button is clear of its title
  const runSide = panel.locator('.wf-run .wf-side')
  const boxOf = async (l) => {
    const b = await l.boundingBox()
    return b && { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }
  }
  console.log(`     (Runs at the default window size: run canvas ${(await boxOf(graph))?.w}px wide, side panel ${(await boxOf(runSide))?.w}px)`)
  check('at the default window size the run canvas keeps at least 310px beside the side panel', ((await graph.boundingBox())?.width ?? 0) >= 310, true)
  check("the side panel's collapse button is clear of the Runs title", await overlap(runSide.locator('.wf-side-collapse'), runSide.locator('.wf-inspector-title')), false)
  // A succeeded step's record starts folded; picking its card unfolds it and marks it. Records shown while their step
  // ran start unfolded (and stay so), so the finished run is shown afresh first: Edit, then Runs again
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
  await panel.locator('.wf-mode button[data-mode="runs"]').click()
  check('…back in Runs, the finished run is shown again', await until(() => graph.locator('.wf-node.status-succeeded').count(), 5), 5)
  const record = (id) => panel.locator(`.workflow-run-step[data-node="${id}"]`)
  const recordOpen = (id) => record(id).locator('details').first().evaluate((el) => el.open)
  const marker = (id) => record(id).locator('summary').first().evaluate((el) => getComputedStyle(el, '::before').content)
  check('a succeeded step that is not the last starts folded', await recordOpen('shell1'), false)
  check('…its head marked ▸', await marker('shell1'), '"▸"')
  check('…its fields hidden', await record('shell1').locator('.workflow-step-body').isVisible(), false)
  await graph.locator('.wf-node[data-step="shell1"]').click()
  check('picking its card unfolds its record', await until(() => recordOpen('shell1'), true), true)
  check('…and marks it', await until(() => record('shell1').evaluate((el) => el.classList.contains('picked')), true), true)
  check('…its head now marked ▾', await marker('shell1'), '"▾"')
  await shot(win, '5-runs-card-picked')
  // …and a record's head picks its card, unfolding or folding its record
  await record('trigger').locator('summary').click()
  check("a record's head selects its card", await until(() => graph.locator('.react-flow__node.selected .wf-node[data-step="trigger"]').count(), 1), 1)
  check('…unfolds its record', await until(() => recordOpen('trigger'), true), true)
  check('…and marks it, not the one before', await until(async () => [await record('trigger').evaluate((el) => el.classList.contains('picked')), await record('shell1').evaluate((el) => el.classList.contains('picked'))], [true, false]), [true, false])
  await record('trigger').locator('summary').click()
  check('its head again folds it, its card still selected', [await until(() => recordOpen('trigger'), false), await graph.locator('.react-flow__node.selected .wf-node[data-step="trigger"]').count()], [false, 1])
  // The card already selected, clicked again: its record unfolds (no selection changes, the click itself says so)
  await graph.locator('.wf-node[data-step="trigger"]').click()
  check('the selected card, clicked again, unfolds its folded record', await until(() => recordOpen('trigger'), true), true)
  check('…its card still selected, its record still marked', [await graph.locator('.react-flow__node.selected .wf-node[data-step="trigger"]').count(), await record('trigger').evaluate((el) => el.classList.contains('picked'))], [1, true])
  await record('trigger').locator('summary').click()
  check('…and its head folds it once more: the head does not unfold what it just folded', [await until(() => recordOpen('trigger'), false), await sleep(400), await recordOpen('trigger')], [false, undefined, false])
  // The empty canvas clicked: nothing is picked
  await graph.locator('.react-flow__pane').click({ position: { x: 12, y: 60 } })
  check('a click on the empty run canvas picks nothing', await until(() => panel.locator('.workflow-run-step.picked').count(), 0), 0)
  check('the page did not scroll', await panel.evaluate((el) => el.scrollTop), 0)
  check('in Runs the page has nothing to scroll: the side panel scrolls instead', await panel.evaluate((el) => el.scrollHeight <= el.clientHeight), true)

  // A second run: each run is fitted to the run canvas when it shows
  const runView = () => graph.locator('.react-flow__viewport').getAttribute('style')
  const runFit = async () => {
    let [last, now] = [null, await runView()]
    while (now !== last) {
      await sleep(300)
      ;[last, now] = [now, await runView()]
    }
    const box = await graph.boundingBox()
    const boxes = await graph.locator('.wf-node').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })))
    const inside = boxes.filter((r) => r.w > 0 && r.h > 0 && r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.width && r.y + r.h <= box.y + box.height).length
    return { cards: inside, zoomed: Number(/scale\(([\d.]+)\)/.exec(now ?? '')?.[1] ?? NaN) > 0.3 }
  }
  check('the run canvas fits its five cards at a sane zoom', await runFit(), { cards: 5, zoomed: true })
  const firstRun = await panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run')
  await panel.locator('.wf-toolbar-run').click()
  await dialog.locator('.workflow-run-footer button[type="submit"]').click()
  check('a second run joins the list', await until(() => panel.locator('.workflow-runs .workflow-run-open').count(), 2), 2)
  check('…and is the one shown', await until(async () => {
    const shown = await panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run').catch(() => null)
    return shown !== null && shown !== firstRun
  }, true), true)
  check('…run to its end', await until(() => graph.locator('.wf-node.status-succeeded').count(), 5, 30_000), 5)
  check('…fitted to the run canvas', await runFit(), { cards: 5, zoomed: true })
  // From one run to another: the canvas keeps the run it drew (under that run's own label) until the next
  // one arrives. It never draws the workflow as it is now (a canvas with no run label) in between.
  const secondRun = await panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run')
  check("the run label names the run drawn", await until(() => panel.locator('.wf-run-label').getAttribute('data-run').catch(() => null), secondRun), secondRun)
  await win.evaluate(() => {
    const area = document.querySelector('.wf-run')
    const seen = { bare: false, labels: [], mismatched: false }
    const look = () => {
      const label = area.querySelector('.wf-run-label')?.getAttribute('data-run') ?? null
      if (area.querySelector('.wf-run-graph') && label === null) seen.bare = true
      if (label !== null && seen.labels.at(-1) !== label) seen.labels.push(label)
      // A detail in the panel is the run chosen: once it shows, the canvas draws that run too
      const selected = area.querySelector('.workflow-run-open[aria-current="true"]')?.getAttribute('data-run') ?? null
      if (area.querySelector('.workflow-run-view') && label !== selected) seen.mismatched = true
    }
    look()
    window.__runSwitch = { seen, observer: new MutationObserver(look) }
    window.__runSwitch.observer.observe(area, { subtree: true, childList: true, attributes: true })
  })
  await panel.locator(`.workflow-runs .workflow-run-open[data-run="${firstRun}"]`).click()
  check('the first run, chosen in the list, is the one shown', await until(() => panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run'), firstRun), firstRun)
  check('…with nothing picked', await until(() => panel.locator('.workflow-run-step.picked').count(), 0), 0)
  check('…fitted to the run canvas too', await runFit(), { cards: 5, zoomed: true })
  check('between the two runs the canvas never drew the workflow without a run, and its label went from one run to the other', await win.evaluate(() => {
    window.__runSwitch.observer.disconnect()
    return window.__runSwitch.seen
  }), { bare: false, labels: [secondRun, firstRun], mismatched: false })
  // The workflow changed since: a run of an earlier version says so
  await saveElsewhere('failed')
  check('a run of an earlier version says so', await until(async () => /version \d+, current is \d+/.test((await panel.locator('.wf-run-label').textContent().catch(() => '')) ?? ''), true), true)
  await saveElsewhere(null)
  // Folded, the side panel is a rail at the run area's right edge; a card picked unfolds it
  await runSide.locator('.wf-side-collapse').click()
  const rail = panel.locator('.wf-run .wf-side-rail')
  check('the side panel folds to a rail', await until(() => rail.count(), 1), 1)
  check('…at the right edge of the run area, as tall as it', await until(async () => {
    const [area, r] = [await panel.locator('.wf-run').boundingBox(), await rail.boundingBox()]
    return !!area && !!r && Math.abs(r.x + r.width - (area.x + area.width)) <= 1 && Math.abs(r.height - area.height) <= 1
  }, true), true)
  await graph.locator('.wf-node[data-step="if1"]').click()
  check('a card picked unfolds the panel, its record open', await until(async () => (await runSide.count()) === 1 && (await recordOpen('if1').catch(() => false)), true), true)
  // Edit and back: the canvas was kept while Runs showed, and still draws its cards inside its box
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
  const cardsInCanvas = async () => {
    const box = await canvas.boundingBox()
    if (!box) return null
    const boxes = await canvas.locator('.wf-node').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })))
    return boxes.filter((r) => r.w > 0 && r.h > 0 && r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.width && r.y + r.h <= box.y + box.height).length
  }
  check('back in Edit the canvas still shows its five cards', await until(cardsInCanvas, 5), 5)
  console.log(`     (back in Edit: canvas ${await canvasWidth()}px wide; page scrollTop ${await panel.evaluate((el) => el.scrollTop)})`)
  await panel.locator('.wf-mode button[data-mode="runs"]').click()
  check('…and Runs still shows the run', await until(() => panel.locator('.workflow-run-head strong').textContent().catch(() => null), 'Succeeded'), 'Succeeded')

  // A workspace first drawn while Runs shows (its canvas mounted hidden) still fits its steps when Edit shows.
  // Duplicate, from the ⋯ menu in Runs, opens the copy that way; then the first workflow's row, clicked in Runs.
  const firstId = (await stored()).id
  const copyOf = async () => (await project()).workflows?.find((w) => w.name === 'New workflow copy') ?? null
  const zoom = async () => Number(/scale\(([\d.]+)\)/.exec((await viewport()) ?? '')?.[1] ?? NaN)
  /** In Edit: every card inside the canvas and the zoom, once the view rests */
  const fitted = async () => {
    await until(() => canvas.isVisible(), true)
    await until(cardsInCanvas, 5, 5000)
    await settle()
    return { cards: await cardsInCanvas(), zoomed: (await zoom()) > 0.3 }
  }
  await panel.locator('.wf-toolbar-more').click()
  await panel.locator('.wf-menu [data-action="duplicate"]').click()
  check('Duplicate makes a copy, off', await until(async () => (await copyOf())?.enabled ?? null, false), false)
  const copyId = (await copyOf()).id
  check('…and opens it, still in Runs', [await until(() => panel.locator('.wf-toolbar-name').textContent(), 'New workflow copy'), await panel.locator('.wf-mode button[data-mode="runs"]').getAttribute('aria-pressed')], ['New workflow copy', 'true'])
  check('a workflow with no runs says so, with a way to start one', await until(() => panel.locator('.wf-empty .wf-empty-run').count(), 1), 1)
  check('…and its canvas shows its steps, all unreached', await until(async () => (await panel.locator('.wf-run-graph .wf-node').count()) > 0 && (await panel.locator('.wf-run-graph .wf-node[class*="status-"]').count()) === 0, true), true)
  check('…with no run label', await panel.locator('.wf-run-label').count(), 0)
  await shot(win, '6-runs-empty')
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
  const copyFit = await fitted()
  console.log(`     (the copy, first drawn hidden: ${copyFit.cards} of 5 cards inside the canvas, viewport ${await viewport()})`)
  check("the copy's canvas, first drawn while Runs showed, fits its five cards at a sane zoom", copyFit, { cards: 5, zoomed: true })
  await panel.locator('.wf-mode button[data-mode="runs"]').click()
  await panel.locator(`.workflow-row[data-workflow="${firstId}"] .ld-row-main`).click()
  check("the first workflow's row, clicked in Runs, opens it in Runs", [await until(() => panel.locator('.wf-toolbar-name').textContent(), 'New workflow'), await panel.locator('.wf-mode button[data-mode="runs"]').getAttribute('aria-pressed')], ['New workflow', 'true'])
  // No run is chosen now (the row's click dropped the choice): the newest run shows, and it stays the one
  // shown when another starts elsewhere (over the sdk, as a trigger's would: nothing chooses that one)
  const shownRun = () => panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run').catch(() => null)
  check('with no run chosen the newest run shows', [await win.evaluate(() => window.__store.getState().workflowRunChosen), await until(shownRun, secondRun), await until(() => panel.locator('.wf-run-label').getAttribute('data-run').catch(() => null), secondRun)], [null, secondRun, secondRun])
  const { runId: thirdRun } = await sdk.request('workflow.run', { projectId, workflowId: firstId, worktreeId: (await project()).repositories[0].worktrees.find((w) => w.branch === 'main').id, inputs: {} })
  check('a run started elsewhere joins the list, on top', [await until(() => panel.locator('.workflow-runs .workflow-run-open').count(), 3), await panel.locator('.workflow-runs .workflow-run-open').first().getAttribute('data-run')], [3, thirdRun])
  check('…and runs to its end', await until(async () => (await sdk.request('workflowRun.get', { projectId, runId: thirdRun })).run.status, 'succeeded', 30_000), 'succeeded')
  check('…its row says so', await until(() => panel.locator(`.workflow-runs .workflow-run-open[data-run="${thirdRun}"] strong`).textContent().catch(() => null), 'Succeeded'), 'Succeeded')
  check('…while the run that was shown stays shown: list, canvas and detail', [await win.evaluate(() => window.__store.getState().workflowRunChosen), await shownRun(), await panel.locator('.wf-run-label').getAttribute('data-run'), await panel.locator('.workflow-run-view').count()], [null, secondRun, secondRun, 1])
  await panel.locator('.wf-mode button[data-mode="edit"]').click()
  const rowFit = await fitted()
  console.log(`     (the first workflow, chosen in Runs: ${rowFit.cards} of 5 cards inside the canvas, viewport ${await viewport()})`)
  check('…and its canvas fits its five cards at a sane zoom', rowFit, { cards: 5, zoomed: true })

  // The delete question with the longest name a workflow can have: Delete and Keep stay inside the workspace
  await panel.locator(`.workflow-row[data-workflow="${copyId}"] .ld-row-main`).click()
  const longName = 'A very long workflow name that goes on and on until it is eighty characters long'
  check('the long name is 80 characters', longName.length, 80)
  {
    const w = await copyOf()
    await sdk.request('workflow.save', { projectId, workflow: { id: w.id, name: longName, enabled: w.enabled, inputs: w.inputs, nodes: w.nodes, edges: w.edges, settings: w.settings }, expectedVersion: w.version })
  }
  check('the copy shows its long name', await until(() => panel.locator('.wf-toolbar-name').textContent(), longName), longName)
  await panel.locator('.wf-toolbar-more').click()
  await panel.locator('.wf-menu [data-action="delete"]').click()
  check('Delete… asks, naming it', await until(() => panel.locator('.wf-confirm').textContent().catch(() => null), `Delete “${longName}” and its runs?`), `Delete “${longName}” and its runs?`)
  const insideWorkspace = async (l) => {
    const [box, b] = [await panel.locator('.wf-workspace').boundingBox(), await l.boundingBox()]
    return !!box && !!b && b.width > 0 && b.x >= box.x && b.y >= box.y && b.x + b.width <= box.x + box.width + 0.5 && b.y + b.height <= box.y + box.height
  }
  const deleteButton = panel.locator('.wf-toolbar-end .danger-button')
  const keepButton = panel.locator('.wf-toolbar-end button:text-is("Keep")')
  check('Delete and Keep are inside the workspace', [await insideWorkspace(deleteButton), await insideWorkspace(keepButton)], [true, true])
  check('…the question too', await insideWorkspace(panel.locator('.wf-confirm')), true)
  await keepButton.click()
  check('Keep puts the toolbar back', await until(() => panel.locator('.wf-confirm').count(), 0), 0)
  check('…with the focus on ⋯', await until(() => win.evaluate(() => document.activeElement?.classList.contains('wf-toolbar-more') ?? false), true), true)
  check('…and the copy is still there', (await copyOf()) === null && (await project()).workflows?.some((w) => w.id === copyId), true)
  await panel.locator('.wf-toolbar-more').click()
  await panel.locator('.wf-menu [data-action="delete"]').click()
  await deleteButton.click()
  check('Delete removes the copy', await until(async () => (await project()).workflows?.some((w) => w.id === copyId) ?? null, false), false)
  check('…and the page goes on with the first workflow', await until(() => panel.locator('.wf-toolbar-name').textContent().catch(() => null), 'New workflow'), 'New workflow')

  // ---- 4. W6a, Trek steps: a typed agent, a quick button in its tab, custom tags, Speak with no voice key --------------

  check('the server offers Trek steps', sdk.welcome?.capabilities.includes('workflowTrekSteps') ?? null, true)
  check("the window's Trek steps feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowTrekSteps), true), true)
  const TYPE_PROMPT = 'You are Doctor Chopper, the reviewer'
  const TYPE_MESSAGE = 'Check this branch over'
  await sdk.request('project.updateSettings', {
    projectId,
    settings: {
      sessionTypes: [{ id: 'chopper', name: 'Doctor Chopper', systemPrompt: TYPE_PROMPT, initialMessage: TYPE_MESSAGE }],
      terminalButtons: [{ id: 'linear-plan', label: 'Linear Plan', text: 'Plan {TICKET} on [branch]' }],
      customTags: [{ id: 'my-pr', name: 'My Pr', color: '#5dabef' }, { id: 'review', name: 'Review', color: '#e2a336' }]
    }
  })
  check('the session type, the quick button and the custom tags are saved', await until(async () => {
    const { settings } = await project()
    return [settings.sessionTypes?.map((t) => t.name), settings.terminalButtons?.map((b) => b.label), settings.customTags?.map((t) => t.name)]
  }, [['Doctor Chopper'], ['Linear Plan'], ['My Pr', 'Review']]), [['Doctor Chopper'], ['Linear Plan'], ['My Pr', 'Review']])

  const wfNode = (id, kind, x, config = {}, extra = {}) => ({ id, kind, position: { x, y: 400 }, config, ...extra })
  const wfEdge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
  const trekDraft = (name, buttonId) => ({
    name,
    enabled: true,
    inputs: [],
    nodes: [
      wfNode('trigger', 'trigger.manual', 0),
      // A session type and no prompt: the type's first message
      wfNode('agent1', 'action.startAgent', 280, { prompt: '', sessionTypeId: 'chopper', wait: true }),
      wfNode('qb1', 'action.quickButton', 560, { buttonId, where: 'step', from: 'agent1', inputs: { TICKET: 'ENG-7' }, wait: true }),
      wfNode('tags1', 'action.customTags', 840, { add: ['my-pr'], remove: [] }),
      wfNode('speak1', 'action.speak', 1120, { text: 'Finished {{ worktree.branch }}' }, { onError: 'continue' }),
      wfNode('end', 'logic.end', 1400)
    ],
    edges: [wfEdge('trigger', 'next', 'agent1'), wfEdge('agent1', 'next', 'qb1'), wfEdge('qb1', 'next', 'tags1'), wfEdge('tags1', 'next', 'speak1'), wfEdge('speak1', 'next', 'end')],
    settings: { concurrency: 'skip' }
  })
  const savedTrek = await sdk.request('workflow.save', { projectId, workflow: trekDraft('Trek steps', 'linear-plan') })
  check('the Trek steps workflow saves with no problems', savedTrek.problems, [])
  const mainWorktree = (await project()).repositories[0].worktrees.find((w) => w.branch === 'main')
  const { runId: trekRun } = await sdk.request('workflow.run', { projectId, workflowId: savedTrek.id, worktreeId: mainWorktree.id, inputs: {} })
  const trekRunOf = async () => (await sdk.request('workflowRun.get', { projectId, runId: trekRun })).run
  const trekStep = async (nodeId) => (await trekRunOf()).steps.find((s) => s.nodeId === nodeId) ?? null
  check('the run gets to End and succeeds', await until(async () => (await trekRunOf()).status, 'succeeded', 40_000), 'succeeded')
  check('…each step as expected, Speak failed and the run went on', await Promise.all(['agent1', 'qb1', 'tags1', 'speak1', 'end'].map(async (id) => (await trekStep(id))?.status ?? null)), ['succeeded', 'succeeded', 'succeeded', 'failed', 'succeeded'])

  // Start agent: a session of the type, started with its first message and system prompt
  const agentStep = await trekStep('agent1')
  check("Start agent's record has the type's message and name", [agentStep?.inputs?.prompt, agentStep?.inputs?.title, agentStep?.inputs?.sessionTypeId], [TYPE_MESSAGE, 'Doctor Chopper', 'chopper'])
  const agentSession = (await project()).repositories[0].worktrees.find((w) => w.id === mainWorktree.id)?.sessions.find((s) => s.id === agentStep?.sessionId)
  check("…its session, in the run's worktree, is of the type and the run's", [agentSession?.sessionTypeId ?? null, agentSession?.title ?? null, agentSession?.context?.kind ?? null, agentSession?.context?.nodeId ?? null], ['chopper', 'Doctor Chopper', 'workflow', 'agent1'])
  const launchArgs = existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8') : ''
  check("…the agent got the type's system prompt, and its first message after its session id", [launchArgs.includes(TYPE_PROMPT), launchArgs.includes(`--session-id ${agentSession?.agentSessionId ?? agentStep?.sessionId} ${TYPE_MESSAGE}`)], [true, true])

  // Run quick button: the button's text, filled in, typed into the same session
  const qbStep = await trekStep('qb1')
  check("Run quick button prompted Start agent's session with the filled text", [qbStep?.sessionId === agentStep?.sessionId, qbStep?.inputs?.text ?? null, qbStep?.inputs?.button ?? null], [true, 'Plan ENG-7 on main', 'Linear Plan'])
  const typed = async () => (existsSync(agentInput) ? readFileSync(agentInput, 'utf8').split('\n').filter(Boolean) : [])
  check('…and the agent read it from its terminal', await until(typed, ['Plan ENG-7 on main']), ['Plan ENG-7 on main'])

  // Custom tags: My Pr on the branch
  check('Custom tags says the tags now on the branch', (await trekStep('tags1'))?.outputs?.tags ?? null, ['My Pr'])
  check("…and the branch's custom tags include My Pr", await until(async () => (await project()).repositories[0].branchData?.main?.customTags ?? null, ['my-pr']), ['my-pr'])

  // Speak: no ElevenLabs key on this server
  check('Speak fails: voice is not set up', (await trekStep('speak1'))?.error ?? null, "Voice isn't set up on this server")

  // A save naming a quick button the project doesn't have: the problem, and the workflow stays off
  const savedGone = await sdk.request('workflow.save', { projectId, workflow: trekDraft('Gone button', 'no-such-button') })
  check('a save naming a missing quick button answers the problem', savedGone.problems.filter((p) => p.severity === 'error').map((p) => [p.nodeId, p.field ?? null, p.message]), [['qb1', 'buttonId', "that quick button isn't in this project"]])
  check('…and stores the workflow off', (await project()).workflows?.find((w) => w.id === savedGone.id)?.enabled ?? null, false)

  // ---- 5. W6b, Promote / Return from primary: a hand-off through the main checkout, a queue, a cancelled holder -------

  check('the server offers Promote and Return from primary', sdk.welcome?.capabilities.includes('workflowPrimary') ?? null, true)
  check("the window's primary feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowPrimary), true), true)
  // The main checkout as git sees it (null when git can't say); no optional locks, so a read never takes the index lock from the server's git
  const headOf = () => {
    try {
      return git('-C', repo, 'symbolic-ref', '--short', 'HEAD').trim()
    } catch {
      return null
    }
  }
  const statusOf = () => git('-C', repo, '--no-optional-locks', 'status', '--porcelain').trim()
  check('the main checkout is on main and clean before the promotes', [headOf(), statusOf()], ['main', ''])
  const repositoryId = (await project()).repositories[0].id
  const branchInput = [{ key: 'branch', label: 'Branch', type: 'string', required: true }]
  const runOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run

  // A hand-off: a new worktree's agent, its branch promoted, a quick button into the moved session, then returned
  const handOff = {
    name: 'Primary hand-off',
    enabled: true,
    inputs: branchInput,
    nodes: [
      wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: true }),
      wfNode('wt1', 'action.createWorktree', 280, { repositoryId, branch: '{{ inputs.branch }}' }),
      wfNode('agent1', 'action.startAgent', 560, { prompt: 'Look around', wait: true }),
      wfNode('promote1', 'action.promote', 840, { timeoutMinutes: 2 }),
      wfNode('qb1', 'action.quickButton', 1120, { buttonId: 'linear-plan', where: 'step', from: 'agent1', inputs: { TICKET: 'ENG-8' }, wait: true }),
      wfNode('return1', 'action.returnFromPrimary', 1400),
      wfNode('end', 'logic.end', 1680)
    ],
    edges: [wfEdge('trigger', 'next', 'wt1'), wfEdge('wt1', 'next', 'agent1'), wfEdge('agent1', 'next', 'promote1'), wfEdge('promote1', 'next', 'qb1'), wfEdge('qb1', 'next', 'return1'), wfEdge('return1', 'next', 'end')],
    settings: { concurrency: 'parallel' }
  }
  const savedHandOff = await sdk.request('workflow.save', { projectId, workflow: handOff })
  check('the hand-off workflow saves with no problems', savedHandOff.problems, [])
  const { runId: handRun } = await sdk.request('workflow.run', { projectId, workflowId: savedHandOff.id, inputs: { branch: 'w6b-one' } })
  check('the hand-off run succeeds', await until(async () => (await runOf(handRun)).status, 'succeeded', 60_000), 'succeeded')
  const hand = await runOf(handRun)
  const handStep = (id) => hand.steps.find((s) => s.nodeId === id) ?? null
  check('…every step succeeded', ['wt1', 'agent1', 'promote1', 'qb1', 'return1', 'end'].map((id) => handStep(id)?.status ?? null), Array(6).fill('succeeded'))
  if (hand.status !== 'succeeded') console.log(`     (the hand-off run: ${JSON.stringify(hand.steps.map((s) => [s.nodeId, s.status, s.error ?? null]))})`)
  check('Promote moved the branch into the main checkout', handStep('promote1')?.outputs?.branch ?? null, 'w6b-one')
  check("Run quick button reached Start agent's session, moved with the branch", [handStep('qb1')?.sessionId === handStep('agent1')?.sessionId, handStep('qb1')?.inputs?.text ?? null], [true, 'Plan ENG-8 on w6b-one'])
  check('…and the agent read it', await until(async () => (await typed()).includes('Plan ENG-8 on w6b-one'), true, 30_000), true)
  const back = (await project()).repositories[0].worktrees.find((w) => w.id === handStep('return1')?.outputs?.worktreeId)
  check('Return from primary put the branch in a new worktree', [back?.branch ?? null, back?.isMain ?? null], ['w6b-one', false])
  check("…the run's subject is that worktree, and it holds nothing", [hand.subject?.worktreeId === back?.id, hand.primary ?? null, hand.notes ?? null], [true, null, null])
  check('…and the main checkout is back on main, clean', [headOf(), statusOf()], ['main', ''])

  // A queue: run A holds the main checkout until it is answered; run B waits behind it, then takes it; B, cancelled while
  // it holds it, gives it back by itself
  const holdIt = {
    name: 'Hold the main checkout',
    enabled: true,
    inputs: branchInput,
    nodes: [
      wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: true }),
      wfNode('wt1', 'action.createWorktree', 280, { repositoryId, branch: '{{ inputs.branch }}' }),
      wfNode('promote1', 'action.promote', 560, { timeoutMinutes: 5 }),
      wfNode('ask', 'decide.request', 840, { question: 'Done with the main checkout?', options: [{ key: 'done', label: 'Done' }, { key: 'keep', label: 'Keep it' }] }),
      wfNode('return1', 'action.returnFromPrimary', 1120),
      wfNode('end', 'logic.end', 1400)
    ],
    edges: [wfEdge('trigger', 'next', 'wt1'), wfEdge('wt1', 'next', 'promote1'), wfEdge('promote1', 'next', 'ask'), wfEdge('ask', 'done', 'return1'), wfEdge('ask', 'keep', 'end'), wfEdge('return1', 'next', 'end')],
    settings: { concurrency: 'parallel' }
  }
  const savedHold = await sdk.request('workflow.save', { projectId, workflow: holdIt })
  check('the hold workflow saves with no problems', savedHold.problems, [])
  const holdState = async (runId) => {
    const r = await runOf(runId)
    return [r.wait?.kind ?? null, r.primary?.branch ?? null]
  }
  const { runId: runA } = await sdk.request('workflow.run', { projectId, workflowId: savedHold.id, inputs: { branch: 'w6b-a' } })
  check('run A holds the main checkout and waits for its answer', await until(() => holdState(runA), ['decision', 'w6b-a'], 30_000), ['decision', 'w6b-a'])
  check('…the main checkout is on its branch', headOf(), 'w6b-a')
  const { runId: runB } = await sdk.request('workflow.run', { projectId, workflowId: savedHold.id, inputs: { branch: 'w6b-b' } })
  check('run B waits for the main checkout, first in line', await until(async () => {
    const w = (await runOf(runB)).wait
    return [w?.kind ?? null, w?.position ?? null]
  }, ['primary', 1], 30_000), ['primary', 1])
  // Why it waits: A's branch is in the main checkout, as the queue's next look (within 10 s) says on B's summary and its wait
  const blockedB = await until(async () => (await project()).workflowRuns?.find((r) => r.id === runB)?.blocked?.branch ?? null, 'w6b-a', 30_000)
  check("run B's summary says the main checkout blocks it: on A's branch", blockedB, 'w6b-a')
  check('…and workflowRun.get says so on its wait', (await runOf(runB)).wait?.blocked?.reason ?? null, 'branch')
  const waitingStep = (await runOf(runA)).steps.findLastIndex((s) => s.status === 'waiting')
  await sdk.request('workflowRun.answer', { projectId, runId: runA, nodeId: 'ask', step: waitingStep, key: 'done' })
  check('run A gives it back and succeeds', await until(async () => (await runOf(runA)).status, 'succeeded', 30_000), 'succeeded')
  // B wakes on the return's worktree activity, or at the engine's next 10 s poll
  check('run B takes the main checkout after it', await until(() => holdState(runB), ['decision', 'w6b-b'], 30_000), ['decision', 'w6b-b'])
  check("…the main checkout is on B's branch", headOf(), 'w6b-b')
  await sdk.request('workflowRun.cancel', { projectId, runId: runB })
  check('cancelled while holding, run B gives the main checkout back by itself', await until(async () => {
    const r = await runOf(runB)
    return [r.status, (r.notes ?? []).some((n) => n.startsWith('Returned w6b-b from the main checkout to ')), r.primary ?? null]
  }, ['cancelled', true, null], 30_000), ['cancelled', true, null])
  check('…and the main checkout is back on main, clean', [headOf(), statusOf()], ['main', ''])
  check("…and B's branch is in a worktree again", await until(async () => (await project()).repositories[0].worktrees.some((w) => w.branch === 'w6b-b' && !w.isMain), true), true)

  // ---- 6. W7a, Start agents: three fake agents in one step, a wait for all of them, a quick button into one's tab ------

  check('the server offers Start agents', sdk.welcome?.capabilities.includes('workflowAgents') ?? null, true)
  check("the window's agents feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowAgents), true), true)
  const agentsDraft = {
    name: 'Three agents',
    enabled: true,
    inputs: [],
    nodes: [
      wfNode('trigger', 'trigger.manual', 0),
      wfNode('team', 'action.startAgents', 280, {
        agents: [
          // Section 4's session type, no prompt: the type's first message
          { key: 'luffy', sessionTypeId: 'chopper', prompt: '' },
          { key: 'franky', prompt: 'Check the Docker setup on {{ worktree.branch }}' },
          { key: 'nami', prompt: 'Plan the work', title: "Nami's Plan" }
        ],
        wait: true,
        timeoutMinutes: 2
      }),
      wfNode('qb1', 'action.quickButton', 560, { buttonId: 'linear-plan', where: 'step', from: 'team', agent: 'franky', inputs: { TICKET: 'ENG-9' }, wait: true }),
      wfNode('end', 'logic.end', 840)
    ],
    edges: [wfEdge('trigger', 'next', 'team'), wfEdge('team', 'next', 'qb1'), wfEdge('qb1', 'next', 'end')],
    settings: { concurrency: 'skip' }
  }
  const savedAgents = await sdk.request('workflow.save', { projectId, workflow: agentsDraft })
  check('the Start agents workflow saves with no problems', savedAgents.problems, [])
  // The main checkout, back on main after section 5
  const w7Main = (await project()).repositories[0].worktrees.find((w) => w.isMain)
  const { runId: agentsRun } = await sdk.request('workflow.run', { projectId, workflowId: savedAgents.id, worktreeId: w7Main.id, inputs: {} })
  const agentsRunOf = async () => (await sdk.request('workflowRun.get', { projectId, runId: agentsRun })).run
  check('the Start agents run succeeds', await until(async () => (await agentsRunOf()).status, 'succeeded', 60_000), 'succeeded')
  const agentsDone = await agentsRunOf()
  const teamStep = agentsDone.steps.find((s) => s.nodeId === 'team') ?? null
  const teamAgents = teamStep?.outputs?.agents ?? {}
  check('Start agents waited for all three, each done', Object.entries(teamAgents).map(([key, a]) => [key, a.status]), [['luffy', 'done'], ['franky', 'done'], ['nami', 'done']])
  const w7Ids = Object.values(teamAgents).map((a) => a.sessionId)
  const w7Sessions = (await project()).repositories[0].worktrees.find((w) => w.id === w7Main.id)?.sessions ?? []
  check("…three sessions in the run's worktree, the run's, titled as the step says", w7Ids.map((id) => {
    const session = w7Sessions.find((s) => s.id === id)
    return [session?.title ?? null, session?.context?.nodeId ?? null]
  }), [['Doctor Chopper', 'team'], ['Three agents · team · franky', 'team'], ["Nami's Plan", 'team']])
  check('…and the step recorded what each got', Object.values(teamStep?.inputs?.agents ?? {}).map((a) => a.prompt), [TYPE_MESSAGE, 'Check the Docker setup on main', 'Plan the work'])
  const w7Button = agentsDone.steps.find((s) => s.nodeId === 'qb1') ?? null
  check("Run quick button went to franky's tab", [w7Button?.sessionId === teamAgents.franky?.sessionId, w7Button?.inputs?.agent ?? null, w7Button?.inputs?.text ?? null], [true, 'franky', 'Plan ENG-9 on main'])
  check('…and franky read it', await until(async () => (await typed()).includes('Plan ENG-9 on main'), true, 30_000), true)

  // ---- 7. W7b, findings: agents report them, an If reads the counts, Work through findings fixes them ------------

  check('the server offers findings', sdk.welcome?.capabilities.includes('workflowFindings') ?? null, true)
  check("the window's findings feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowFindings), true), true)
  // The fake agent can't speak MCP: the smoke calls report_finding on its behalf, with the server's own MCP file
  const trekDev = JSON.parse(readFileSync(join(data, 'mcp', `${projectId}.json`), 'utf8')).mcpServers['trek-dev']
  let mcpId = 1
  const mcp = async (method, params) => {
    const res = await fetch(trekDev.url, { method: 'POST', headers: { ...trekDev.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: mcpId++, method, params }) })
    const json = await res.json().catch(() => null)
    if (!res.ok || json?.result === undefined) throw new Error(`trek-dev MCP ${method} failed: HTTP ${res.status}${json?.error?.message ? `: ${json.error.message}` : ''}`)
    return json.result
  }
  await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'workflows-smoke', version: '0' } })
  const report = async (terminalId, args) => {
    const r = await mcp('tools/call', { name: 'report_finding', arguments: { terminalId, ...args } })
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text)
  }
  const w7bMain = (await project()).repositories[0].worktrees.find((w) => w.isMain)
  // A plain session (no workflow started it) has no run to report to
  const { sessionId: plainSession } = await sdk.request('session.start', { projectId, worktreeId: w7bMain.id, cols: 80, rows: 24, title: 'Plain' })
  check('a session no workflow started is refused', await report(plainSession, { severity: 'minor', title: 'x' }), { error: "this session wasn't started by a workflow, so there's no run to report to" })
  const findingsDraft = {
    name: 'Review and fix',
    enabled: true,
    inputs: [],
    nodes: [
      wfNode('trigger', 'trigger.manual', 0),
      wfNode('review', 'action.startAgents', 280, { agents: [{ key: 'luffy', prompt: 'Review the login code' }, { key: 'franky', prompt: 'Review the Docker setup' }], wait: true, timeoutMinutes: 2 }),
      wfNode('reported', 'decide.request', 560, { question: 'Findings reported?', options: [{ key: 'go', label: 'Go on' }, { key: 'stop', label: 'Stop' }] }),
      wfNode('any', 'logic.if', 840, { condition: 'steps.review.passes <= 2 && (steps.review.findings.critical > 0 || steps.review.findings.important > 0)' }),
      wfNode('fix', 'action.workFindings', 1120, { from: ['review'], where: 'new', prompt: 'Fix {{ finding.title }} ({{ finding.severity }} from {{ finding.agent }}) at {{ finding.location }}', timeoutMinutes: 2 }),
      wfNode('end', 'logic.end', 1400)
    ],
    edges: [
      wfEdge('trigger', 'next', 'review'), wfEdge('review', 'next', 'reported'), wfEdge('reported', 'go', 'any'), wfEdge('reported', 'stop', 'end'),
      wfEdge('any', 'true', 'fix'), wfEdge('any', 'false', 'end'), wfEdge('fix', 'next', 'review')
    ],
    settings: { concurrency: 'skip' }
  }
  const savedFindings = await sdk.request('workflow.save', { projectId, workflow: findingsDraft })
  check('the findings workflow saves with no problems', savedFindings.problems, [])
  check('the capability for W8 is offered', sdk.welcome?.capabilities.includes('workflowReviewLoops') ?? null, true)
  const { runId: findingsRun } = await sdk.request('workflow.run', { projectId, workflowId: savedFindings.id, worktreeId: w7bMain.id, inputs: {} })
  const findingsRunOf = async () => (await sdk.request('workflowRun.get', { projectId, runId: findingsRun })).run
  const waitingAt = async () => {
    const r = await findingsRunOf()
    return r.status === 'waiting' && r.wait?.kind === 'decision' ? r.steps.findLastIndex((s) => s.status === 'waiting') : null
  }
  check('both reviewers finish and the run waits at the decision', await until(async () => (await waitingAt()) !== null, true, 60_000), true)
  check("the reviewers' first messages ask for report_finding (W8)", await until(() => readFileSync(agentArgs, 'utf8').includes('This session was started by the workflow "Review and fix". Report each problem you find with the report_finding tool'), true), true)
  const pass1 = await findingsRunOf()
  const reviewers = pass1.steps.find((s) => s.nodeId === 'review')?.outputs?.agents ?? {}
  check('luffy reports a critical finding', await report(reviewers.luffy?.sessionId, { severity: 'critical', title: 'SQL injection in login', file: 'src/login.ts', line: 42, detail: 'Use a bound parameter' }), { recorded: true, id: 'f1' })
  check('franky reports an important and a minor one', [
    await report(reviewers.franky?.sessionId, { severity: 'important', title: 'Port clash with Postgres' }),
    await report(reviewers.franky?.sessionId, { severity: 'minor', title: 'Typo in the README' })
  ], [{ recorded: true, id: 'f2' }, { recorded: true, id: 'f3' }])
  check('a bad severity is refused', await report(reviewers.franky?.sessionId, { severity: 'urgent', title: 'x' }), { error: 'severity must be critical, important or minor' })
  await sdk.request('workflowRun.answer', { projectId, runId: findingsRun, nodeId: 'reported', step: await waitingAt(), key: 'go' })
  // The If takes true; Work through findings starts a fixer with the critical one, then sends the important one; the minor one stays
  check('the run comes back round to the decision after fixing', await until(async () => {
    const r = await findingsRunOf()
    return r.status === 'waiting' && r.steps.filter((s) => s.nodeId === 'reported').length === 2
  }, true, 90_000), true)
  const pass2 = await findingsRunOf()
  const fixStep = pass2.steps.find((s) => s.nodeId === 'fix')
  check('Work through findings fixed two of two, most severe first', [fixStep?.status, fixStep?.outputs?.done, fixStep?.outputs?.total, fixStep?.progress?.index, fixStep?.progress?.total, fixStep?.progress?.ids], ['succeeded', 2, 2, 2, 2, ['f1', 'f2']])
  check("…the fixer's first message was the critical one", readFileSync(agentArgs, 'utf8').includes('Fix SQL injection in login (critical from luffy) at src/login.ts:42'), true)
  // franky's finding has no file: its line ends "at " (a terminal may drop the trailing space)
  check('…and it read the important one next', await until(async () => (await typed()).some((l) => l.startsWith('Fix Port clash with Postgres (important from franky) at')), true, 30_000), true)
  check('the run kept all three findings', (pass2.findings ?? []).map((f) => [f.agent, f.severity]), [['luffy', 'critical'], ['franky', 'important'], ['franky', 'minor']])
  // The second pass reported nothing: its findings are its own (none), so the If goes to End
  await sdk.request('workflowRun.answer', { projectId, runId: findingsRun, nodeId: 'reported', step: await waitingAt(), key: 'go' })
  check('the second pass, with no findings, ends the run', await until(async () => (await findingsRunOf()).status, 'succeeded', 60_000), 'succeeded')
  const ended = await findingsRunOf()
  check('…the If went true then false', ended.steps.filter((s) => s.nodeId === 'any').map((s) => s.port), ['true', 'false'])
  check('a report after the run ended is refused', await report(reviewers.luffy?.sessionId, { severity: 'minor', title: 'late' }), { error: 'the run that started this session has ended' })

  // ---- 7b. Session reuse: a loop's second pass prompts the same reviewers; Close sessions closes them ------------

  check('the server offers session reuse', sdk.welcome?.capabilities.includes('workflowSessionReuse') ?? null, true)
  // Reuse: the first pass starts luffy and franky; after a 1-minute Wait the second pass sends them "Check the fixes again"
  const reuseDraft = {
    name: 'Review again',
    enabled: true,
    inputs: [],
    nodes: [
      wfNode('trigger', 'trigger.manual', 0),
      wfNode('review', 'action.startAgents', 280, { agents: [{ key: 'luffy', prompt: 'Reuse review one' }, { key: 'franky', prompt: 'Reuse review two' }], wait: true, timeoutMinutes: 2, reuse: true, reusePrompt: 'Check the fixes again' }),
      wfNode('again', 'logic.if', 560, { condition: 'steps.review.passes < 2' }),
      wfNode('pause', 'logic.wait', 840, { minutes: 1 }),
      wfNode('close', 'action.closeSessions', 1120, { from: ['review'] }),
      wfNode('end', 'logic.end', 1400)
    ],
    edges: [wfEdge('trigger', 'next', 'review'), wfEdge('review', 'next', 'again'), wfEdge('again', 'true', 'pause'), wfEdge('pause', 'next', 'review'), wfEdge('again', 'false', 'close'), wfEdge('close', 'next', 'end')],
    settings: { concurrency: 'skip' }
  }
  const savedReuse = await sdk.request('workflow.save', { projectId, workflow: reuseDraft })
  check('the reuse workflow saves with no problems', savedReuse.problems, [])
  const { runId: reuseRun } = await sdk.request('workflow.run', { projectId, workflowId: savedReuse.id, worktreeId: w7bMain.id, inputs: {} })
  check('the reuse run succeeds after two passes', await until(async () => (await runOf(reuseRun)).status, 'succeeded', 120_000), 'succeeded')
  const reuseDone = await runOf(reuseRun)
  const reusePasses = reuseDone.steps.filter((s) => s.nodeId === 'review')
  const idsOf = (p) => Object.values(p?.outputs?.agents ?? {}).map((a) => a.sessionId)
  check('…both passes used the same two sessions', [reusePasses.length, idsOf(reusePasses[0]).length, JSON.stringify(idsOf(reusePasses[0])) === JSON.stringify(idsOf(reusePasses[1]))], [2, 2, true])
  check('…the second pass says it reused both', reusePasses[1]?.inputs?.reused ?? null, ['luffy', 'franky'])
  check('…the reviewers read the later-pass prompt', await until(async () => (await typed()).filter((l) => l.startsWith('Check the fixes again')).length >= 2, true, 30_000), true)
  // Close sessions: both reviewers' tabs, once each across the two passes
  check('…Close sessions closed both', reuseDone.steps.find((s) => s.nodeId === 'close')?.outputs ?? null, { closed: 2 })
  const openIds = async () => (await project()).repositories.flatMap((r) => r.worktrees.flatMap((w) => w.sessions.map((s) => s.id)))
  check('…and their tabs are gone', await until(async () => (await openIds()).filter((id) => idsOf(reusePasses[0]).includes(id)).length, 0, 15_000), 0)

  // ---- 8. W7c, Run quick button into an open Global tab: found by its title, the newest one an agent runs ------------

  check('the server offers the extras', sdk.welcome?.capabilities.includes('workflowExtras') ?? null, true)
  await sdk.request('project.updateSettings', { projectId, settings: { globalTerminalButtons: [{ id: 'say-hi', label: 'Say hi', text: 'hi from [session_title]' }] } })
  check('the Global quick button is saved', await until(async () => (await project()).settings.globalTerminalButtons?.map((b) => b.label) ?? null, ['Say hi']), ['Say hi'])
  // A Global tab the user opened (no workflow started it); the smoke doesn't wait for its agent: session.sendPrompt waits for the tab to settle
  const { sessionId: claudeTab } = await sdk.request('session.start', { projectId, worktreeId: null, cols: 80, rows: 24, title: 'Claude' })
  const globalTab = async () => (await project()).globalSessions?.find((s) => s.id === claudeTab) ?? null
  check('the Global tab Claude is open', await until(async () => {
    const s = await globalTab()
    return [s?.title ?? null, s?.status === 'exited']
  }, ['Claude', false]), ['Claude', false])
  const tabDraft = (tabTitle, id) => ({
    ...(id ? { id } : {}),
    name: 'Into the Claude tab',
    enabled: true,
    inputs: [],
    nodes: [
      wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: true }),
      wfNode('qb1', 'action.quickButton', 280, { buttonId: 'say-hi', where: 'globalTab', tabTitle, wait: false }),
      wfNode('end', 'logic.end', 560)
    ],
    edges: [wfEdge('trigger', 'next', 'qb1'), wfEdge('qb1', 'next', 'end')],
    settings: { concurrency: 'skip' }
  })
  const savedTab = await sdk.request('workflow.save', { projectId, workflow: tabDraft('Claude') })
  check('the Global tab workflow saves with no problems', savedTab.problems, [])
  // By hand, with no worktree
  const { runId: tabRun } = await sdk.request('workflow.run', { projectId, workflowId: savedTab.id, inputs: {} })
  check('the run succeeds', await until(async () => (await runOf(tabRun)).status, 'succeeded', 30_000), 'succeeded')
  const tabDone = await runOf(tabRun)
  const tabStep = tabDone.steps.find((s) => s.nodeId === 'qb1') ?? null
  check("…with no worktree, Run quick button went to the Claude tab with the button's filled text", [tabDone.subject ?? null, tabStep?.sessionId === claudeTab, tabStep?.inputs?.where ?? null, tabStep?.inputs?.tab ?? null, tabStep?.inputs?.button ?? null, tabStep?.inputs?.text ?? null], [null, true, 'globalTab', 'Claude', 'Say hi', 'hi from Claude'])
  check('…and the agent read it from its terminal', await until(async () => (await typed()).includes('hi from Claude'), true, 30_000), true)
  // No open tab by that name: the step fails
  const savedNobody = await sdk.request('workflow.save', { projectId, workflow: tabDraft('Nobody', savedTab.id) })
  check('saved for a tab named Nobody, with no problems (the title is found when it runs)', savedNobody.problems, [])
  const { runId: nobodyRun } = await sdk.request('workflow.run', { projectId, workflowId: savedTab.id, inputs: {} })
  check('the run fails', await until(async () => (await runOf(nobodyRun)).status, 'failed', 30_000), 'failed')
  const nobodyStep = (await runOf(nobodyRun)).steps.find((s) => s.nodeId === 'qb1') ?? null
  check('…at Run quick button: no open Global tab named Nobody', [nobodyStep?.status ?? null, nobodyStep?.error ?? null], ['failed', 'no open Global tab named Nobody'])

  // ---- 9. Workflow authoring over MCP: built by an agent, stored off, turned on by the user, run ------------

  const tool = async (name, args) => {
    const r = await mcp('tools/call', { name, arguments: args })
    if (r.isError) throw new Error(`${name}: ${r.content[0].text}`)
    return JSON.parse(r.content[0].text)
  }
  const catalog = await tool('describe_workflow_steps', {})
  check('describe_workflow_steps lists every step kind', catalog.steps.length, 33)
  check('…and the shell step in full', (await tool('describe_workflow_steps', { kinds: ['action.shell'] })).steps[0].ports, ['next'])
  const built = await tool('save_workflow', {
    workflow: {
      name: 'Built by an agent',
      nodes: [{ id: 'start', kind: 'trigger.manual', config: {} }, { id: 'say', kind: 'action.shell', config: { command: 'echo built-by-mcp' } }, { id: 'done', kind: 'logic.end', config: {} }],
      edges: [{ from: { node: 'start', port: 'next' }, to: { node: 'say' } }, { from: { node: 'say', port: 'next' }, to: { node: 'done' } }],
      enabled: true
    },
    reason: 'The smoke builds a workflow'
  })
  check('save_workflow stores it off, with no problems', [built.enabled, built.problems, built.note], [false, [], 'Only the user turns a workflow on or off, on the Workflows page.'])
  const builtStored = () => project().then((p) => p.workflows.find((w) => w.id === built.id))
  check('…laid out left to right, edge ids filled', await builtStored().then((w) => [w.nodes.map((n) => n.position.x), w.edges.map((e) => e.id)]), [[0, 280, 560], ['start-next', 'say-next']])
  // The user turns it on, as the toolbar's switch does
  const before = await builtStored()
  await sdk.request('workflow.save', { projectId, workflow: { ...before, enabled: true }, expectedVersion: before.version })
  check('the user turned it on', (await builtStored()).enabled, true)
  const builtMain = (await project()).repositories[0].worktrees.find((w) => w.isMain)
  const { runId: builtRun } = await tool('run_workflow', { workflow: built.id, worktreeId: builtMain.id, reason: 'The smoke runs it' })
  check('run_workflow runs it to succeeded', await until(async () => (await sdk.request('workflowRun.get', { projectId, runId: builtRun })).run.status, 'succeeded', 30_000), 'succeeded')
  check('…its command printed', (await sdk.request('workflowRun.get', { projectId, runId: builtRun })).run.steps.find((st) => st.nodeId === 'say')?.outputs?.stdout?.trim() ?? null, 'built-by-mcp')
  const got = await tool('get_workflow', { workflow: 'Built by an agent' })
  const renamed = await tool('save_workflow', { workflow: { ...got, name: 'Built and renamed' }, expectedVersion: got.version, reason: 'Rename' })
  check('an agent update keeps it on', [renamed.enabled, renamed.changed], [true, true])

  // ---- 10. W8, Create worktree: a branch that exists is used, never a failure ------------
  git('-C', repo, 'branch', 'w8/existing')
  const w8RepoId = (await project()).repositories[0].id
  const createDraft = (branch) => ({
    name: `Create ${branch}`, enabled: true, inputs: [],
    nodes: [wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: true }), wfNode('mk', 'action.createWorktree', 280, { repositoryId: w8RepoId, branch }), wfNode('end', 'logic.end', 560)],
    edges: [wfEdge('trigger', 'next', 'mk'), wfEdge('mk', 'next', 'end')],
    settings: { concurrency: 'skip' }
  })
  const runCreate = async (branch) => {
    const saved = await sdk.request('workflow.save', { projectId, workflow: createDraft(branch) })
    check(`the Create ${branch} workflow saves with no problems`, saved.problems, [])
    const { runId } = await sdk.request('workflow.run', { projectId, workflowId: saved.id, inputs: {} })
    await until(async () => ['succeeded', 'failed'].includes((await sdk.request('workflowRun.get', { projectId, runId })).run.status), true, 30_000)
    const run = (await sdk.request('workflowRun.get', { projectId, runId })).run
    return { status: run.status, step: run.steps.find((st) => st.nodeId === 'mk') }
  }
  const existing = await runCreate('w8/existing')
  check('a local branch with no worktree is checked out (W8)', [existing.status, existing.step?.outputs?.created, existing.step?.inputs?.used], ['succeeded', true, 'local'])
  const again = await runCreate('w8/existing')
  check('…and a second run uses that worktree as it is', [again.status, again.step?.outputs?.created, again.step?.outputs?.worktreeId], ['succeeded', false, existing.step?.outputs?.worktreeId])
  const fresh = await runCreate('w8/fresh')
  check('a branch nobody has is created', [fresh.status, fresh.step?.inputs?.used], ['succeeded', 'new'])

  // ---- 11. Run workflow: a parent starts a child, waits for it, branches on how it ended ----
  const subMain = (await project()).repositories[0].worktrees.find((w) => w.isMain)
  const savedChild = await sdk.request('workflow.save', {
    projectId,
    workflow: {
      name: 'Child review', enabled: true,
      inputs: [{ key: 'focus', label: 'Focus', type: 'string', required: true }],
      nodes: [wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: false }), wfNode('sh', 'action.shell', 280, { command: 'echo reviewing {{ inputs.focus }}' }), wfNode('end', 'logic.end', 560)],
      edges: [wfEdge('trigger', 'next', 'sh'), wfEdge('sh', 'next', 'end')],
      settings: { concurrency: 'skip' }
    }
  })
  check('the Child review workflow saves with no problems', savedChild.problems, [])
  const savedParent = await sdk.request('workflow.save', {
    projectId,
    workflow: {
      name: 'Hand off', enabled: true, inputs: [],
      nodes: [
        wfNode('trigger', 'trigger.manual', 0, {}),
        wfNode('run1', 'action.runWorkflow', 280, { workflowId: savedChild.id, inputs: { focus: '{{ worktree.branch }}' }, wait: true, timeoutMinutes: 2 }),
        wfNode('ok', 'logic.if', 560, { condition: 'steps.run1.status == "succeeded"' }),
        wfNode('end', 'logic.end', 840),
        wfNode('failed', 'logic.end', 840, { outcome: 'failed' })
      ],
      edges: [wfEdge('trigger', 'next', 'run1'), wfEdge('run1', 'next', 'ok'), wfEdge('ok', 'true', 'end'), wfEdge('ok', 'false', 'failed')],
      settings: { concurrency: 'skip' }
    }
  })
  check('the Hand off workflow saves with no problems', savedParent.problems, [])
  check('the capability for Run workflow is offered', sdk.welcome?.capabilities.includes('workflowSubruns') ?? null, true)
  const { runId: parentRunId } = await sdk.request('workflow.run', { projectId, workflowId: savedParent.id, worktreeId: subMain.id, inputs: {} })
  check('the parent run succeeds, after the child it waited for', await until(async () => (await runOf(parentRunId)).status, 'succeeded', 30_000), 'succeeded')
  const parentDone = await runOf(parentRunId)
  const run1 = parentDone.steps.find((s) => s.nodeId === 'run1') ?? null
  check('…Run workflow ended succeeded, with the child run it started', [run1?.status ?? null, run1?.outputs?.status ?? null, typeof run1?.outputs?.runId], ['succeeded', 'succeeded', 'string'])
  const childRun = run1?.outputs?.runId ? await runOf(run1.outputs.runId) : null
  check('…the child run is the Child review workflow, started by the parent', [childRun?.workflowId ?? null, childRun?.trigger?.by ?? null, childRun?.startedByRun?.runId ?? null], [savedChild.id, 'workflow', parentRunId])
  const childOut = childRun?.steps.find((s) => s.nodeId === 'sh')?.outputs?.stdout ?? ''
  check("…and its command got the parent's input", String(childOut).includes(`reviewing ${subMain.branch ?? 'main'}`), true)
  // A workflow naming itself: saved (create, then update with its id), the problem answers and it is stored off
  const selfDraft = (id) => ({
    ...(id ? { id } : {}),
    name: 'Starts itself', enabled: true, inputs: [],
    nodes: [wfNode('trigger', 'trigger.manual', 0, { allowNoWorktree: true }), wfNode('run1', 'action.runWorkflow', 280, { workflowId: id ?? savedChild.id, inputs: {}, wait: false, timeoutMinutes: 2 }), wfNode('end', 'logic.end', 560)],
    edges: [wfEdge('trigger', 'next', 'run1'), wfEdge('run1', 'next', 'end')],
    settings: { concurrency: 'skip' }
  })
  const selfFirst = await sdk.request('workflow.save', { projectId, workflow: selfDraft(null) })
  const selfSaved = await sdk.request('workflow.save', { projectId, workflow: selfDraft(selfFirst.id) })
  check('a workflow that starts itself saves with a problem', selfSaved.problems.filter((p) => p.severity === 'error').map((p) => [p.nodeId, p.message]), [['run1', "a workflow can't start itself"]])
  check('…and is stored off', (await project()).workflows.find((w) => w.id === selfFirst.id)?.enabled ?? null, false)
  // The desktop: the parent's run links to the child's, and the child's head says who started it
  await panel.locator(`.workflow-row[data-workflow="${savedParent.id}"] .ld-row-main`).click()
  await panel.locator('.wf-mode button[data-mode="runs"]').click()
  await panel.locator(`.workflow-runs .workflow-run-open[data-run="${parentRunId}"]`).click()
  // Run workflow's record: unfold it if it is folded (a succeeded step that isn't the run's last starts folded)
  const run1Record = panel.locator('.workflow-run-step[data-node="run1"]:visible')
  await run1Record.waitFor()
  if (!(await run1Record.locator('> details').evaluate((d) => d.open))) await run1Record.locator('summary.workflow-step-head').click()
  const openChild = run1Record.locator('button:has-text("Open the Child review run")')
  check('the parent run shows a button to the child run', await until(() => openChild.isVisible(), true), true)
  await openChild.click()
  check("the child run's head says it was started by the parent workflow", await until(() => panel.locator('.workflow-run-head .workflow-run-by').textContent().catch(() => null), 'Started by Hand off (workflow)'), 'Started by Hand off (workflow)')
  const openParent = panel.locator('.workflow-run-parent:visible')
  check('…and links back to the parent run', await until(() => openParent.textContent().catch(() => null), 'Open the Hand off run that started it'), 'Open the Hand off run that started it')
  await openParent.click()
  check('…which opens the parent run again', await until(() => panel.locator('.workflow-runs .workflow-run-open[aria-current="true"]').getAttribute('data-run').catch(() => null), parentRunId), parentRunId)
  // ---- 12. Stack slots: a project limit of one dev stack, a second run waits in line, a run's end stops its stack ------
  if (process.platform !== 'win32') {
    check('the server offers stack limits', sdk.welcome?.capabilities.includes('stackLimit') ?? null, true)
    // A stub stack.sh committed to the repo (so each worktree has it): `up` stays up, `down` returns at once
    mkdirSync(join(repo, 'docker', 'stack'), { recursive: true })
    writeFileSync(join(repo, 'docker', 'stack', 'stack.sh'), '#!/bin/bash\ncase "$1" in\n  up) exec sleep 600;;\n  down|destroy) exit 0;;\nesac\n', { mode: 0o755 })
    git('-C', repo, 'add', 'docker/stack/stack.sh')
    git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '-m', 'stub stack')
    for (const name of ['stack-a', 'stack-b']) git('-C', repo, 'worktree', 'add', '-q', '-b', name, join(serverHome, 'repos', name))
    const idOf = async (name) => {
      await until(async () => Boolean((await project()).repositories[0].worktrees.find((w) => w.branch === name)), true, 20_000)
      return (await project()).repositories[0].worktrees.find((w) => w.branch === name)?.id
    }
    const stackA = await idOf('stack-a')
    const stackB = await idOf('stack-b')
    await sdk.request('project.updateSettings', { projectId, settings: { maxRunningStacks: 1 } })
    check('stack.usage starts at none running, limit 1', await sdk.request('stack.usage', { projectId }), { running: 0, max: 1 })
    const stackDraft = {
      name: 'Stack slot',
      enabled: true,
      inputs: [],
      nodes: [
        wfNode('trigger', 'trigger.manual', 0),
        wfNode('stack', 'action.startStack', 280, { waitUntilRunning: false, timeoutMinutes: 5 }),
        wfNode('ask', 'decide.request', 560, { question: 'Done with the stack?', options: [{ key: 'done', label: 'Done' }, { key: 'keep', label: 'Keep it' }] }),
        wfNode('end', 'logic.end', 840)
      ],
      edges: [wfEdge('trigger', 'next', 'stack'), wfEdge('stack', 'next', 'ask'), wfEdge('ask', 'done', 'end'), wfEdge('ask', 'keep', 'end')],
      settings: { concurrency: 'parallel' }
    }
    const savedStack = await sdk.request('workflow.save', { projectId, workflow: stackDraft })
    check('the stack workflow saves with no problems', savedStack.problems, [])
    const stackRunOf = async (runId) => (await sdk.request('workflowRun.get', { projectId, runId })).run
    const stackWaitOf = async (runId) => {
      const w = (await stackRunOf(runId)).wait
      return w?.kind === 'decision' ? ['decision'] : [w?.kind ?? null, w?.position ?? null, w?.running ?? null, w?.max ?? null]
    }
    // The stub `up` processes (sleep 600) as the server's pid files name them, noted while they live
    const upPids = new Set()
    const noteUpPids = () => {
      const dir = join(data, 'stacks')
      if (existsSync(dir)) for (const n of readdirSync(dir).filter((f) => f.endsWith('.pid'))) upPids.add(Number(readFileSync(join(dir, n), 'utf8')))
    }
    const { runId: stackRunA } = await sdk.request('workflow.run', { projectId, workflowId: savedStack.id, worktreeId: stackA, inputs: {} })
    check('run A starts its stack and waits on its decision', await until(() => stackWaitOf(stackRunA), ['decision'], 30_000), ['decision'])
    noteUpPids()
    check('…the project has 1 of 1 stacks running', await sdk.request('stack.usage', { projectId }), { running: 1, max: 1 })
    const { runId: stackRunB } = await sdk.request('workflow.run', { projectId, workflowId: savedStack.id, worktreeId: stackB, inputs: {} })
    check('run B waits for a stack slot, first in line, with the usage', await until(() => stackWaitOf(stackRunB), ['stackSlot', 1, 1, 1], 30_000), ['stackSlot', 1, 1, 1])
    const askedA = (await stackRunOf(stackRunA)).steps.findLastIndex((s) => s.status === 'waiting')
    await sdk.request('workflowRun.answer', { projectId, runId: stackRunA, nodeId: 'ask', step: askedA, key: 'done' })
    check('run A ends and notes that it stopped its stack', await until(async () => {
      const r = await stackRunOf(stackRunA)
      return [r.status, (r.notes ?? []).some((n) => n.startsWith('Stopped the dev stack of stack-a'))]
    }, ['succeeded', true], 30_000), ['succeeded', true])
    // B wakes on A's stop, or at the engine's next 10 s poll
    check('run B takes the slot and waits on its decision', await until(() => stackWaitOf(stackRunB), ['decision'], 30_000), ['decision'])
    noteUpPids()
    check('…the project is again 1 of 1', await sdk.request('stack.usage', { projectId }), { running: 1, max: 1 })
    await sdk.request('workflowRun.cancel', { projectId, runId: stackRunB })
    check('run B cancelled: its stack is stopped and the slot is free', await until(async () => (await sdk.request('stack.usage', { projectId })).running, 0, 30_000), 0)
    check('…with a note, and its stack removed from the run', await until(async () => {
      const r = await stackRunOf(stackRunB)
      return [r.status, (r.notes ?? []).some((n) => n.startsWith('Stopped the dev stack of stack-b')), r.stacks ?? null]
    }, ['cancelled', true, null], 30_000), ['cancelled', true, null])
    // Every `up` the server started is gone once stack.down ran
    const aliveNow = (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    check('no stub stack `up` is left running', [upPids.size, await until(async () => [...upPids].filter(aliveNow).length, 0, 15_000)], [2, 0])
  }

  // ---- 13. Run handling: pause, Mark complete, Run from here ------------------------------------------------------
  {
    check('the server offers run handling', sdk.welcome?.capabilities.includes('workflowRunHandling') ?? null, true)
    const main = (await project()).repositories[0].worktrees.find((w) => w.branch === 'main')
    const n = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
    const e = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
    const draft = (command) => ({
      name: 'Handling', enabled: true, inputs: [], settings: { concurrency: 'skip' },
      nodes: [n('t', 'trigger.manual'), n('w', 'logic.wait', { minutes: 60 }), n('sh', 'action.shell', { command }), n('end', 'logic.end')],
      edges: [e('t', 'next', 'w'), e('w', 'next', 'sh'), e('sh', 'next', 'end')]
    })
    const saved = await sdk.request('workflow.save', { projectId, workflow: draft('exit 3') })
    check('the handling workflow saves with no problems', saved.problems, [])
    const { runId } = await sdk.request('workflow.run', { projectId, workflowId: saved.id, worktreeId: main.id, inputs: {} })
    const runOf = async () => (await sdk.request('workflowRun.get', { projectId, runId })).run
    const at = async () => {
      const r = await runOf()
      return [r.status, r.wait?.kind ?? null, r.steps.at(-1)?.nodeId ?? null]
    }
    check('the run waits on its Wait step', await until(at, ['waiting', 'time', 'w']), ['waiting', 'time', 'w'])
    const paused = (await sdk.request('workflowRun.pause', { projectId, runId })).run
    check('pause: the run says who paused it', [typeof paused.paused?.at, paused.paused?.by], ['number', 'desktop'])
    check('…and the project summary says paused', await until(async () => (await project()).workflowRuns?.find((r) => r.id === runId)?.paused ?? null, true), true)
    // Paused but not held yet (the Wait step is still the current one): Mark complete is allowed
    const doneW = (await sdk.request('workflowRun.completeStep', { projectId, runId, step: 1 })).run
    check('Mark complete on the Wait: it succeeded by hand', [doneW.steps[1].status, doneW.steps[1].manual?.action], ['succeeded', 'complete'])
    check('…and the paused run holds before Run command', await until(at, ['waiting', 'paused', 'w']), ['waiting', 'paused', 'w'])
    await sdk.request('workflowRun.resume', { projectId, runId })
    check('resume: Run command fails the run (exit 3)', await until(async () => (await runOf()).status, 'failed', 30_000), 'failed')
    const w1 = (await project()).workflows.find((w) => w.id === saved.id)
    await sdk.request('workflow.save', { projectId, workflow: { ...draft('exit 0'), id: w1.id }, expectedVersion: w1.version })
    const again = (await sdk.request('workflowRun.runFrom', { projectId, runId, step: 2 })).run
    check('Run from here: running again on the saved version', [again.status, again.workflowVersion], ['running', w1.version + 1])
    check('…it succeeds', await until(async () => (await runOf()).status, 'succeeded', 30_000), 'succeeded')
    const final = await runOf()
    check('…its failed record is set aside and the new one ran', final.steps.map((s) => `${s.nodeId}:${s.status}${s.setAside ? ':aside' : ''}`), ['t:succeeded', 'w:succeeded', 'sh:failed:aside', 'sh:succeeded', 'end:succeeded'])
  }

  // ---- 14. Run handling in the window: Pause, a step's ⋯ menu (Retry, Mark complete), Run from here -------------------
  {
    check("the window's run handling follows the capability", await until(() => win.evaluate(() => window.__features().workflowRunHandling), true), true)
    const main = (await project()).repositories[0].worktrees.find((w) => w.branch === 'main')
    const draft = (command) => ({
      name: 'Handling UI', enabled: true, inputs: [], settings: { concurrency: 'skip' },
      nodes: [
        wfNode('t', 'trigger.manual', 0),
        wfNode('w', 'logic.wait', 280, { minutes: 60 }),
        wfNode('ask', 'decide.request', 560, { question: 'Go on?', options: [{ key: 'go', label: 'Go on' }, { key: 'stop', label: 'Stop here' }] }),
        wfNode('sh', 'action.shell', 840, { command }),
        wfNode('end', 'logic.end', 1120)
      ],
      edges: [wfEdge('t', 'next', 'w'), wfEdge('w', 'next', 'ask'), wfEdge('ask', 'go', 'sh'), wfEdge('ask', 'stop', 'end'), wfEdge('sh', 'next', 'end')]
    })
    const saved = await sdk.request('workflow.save', { projectId, workflow: draft('exit 3') })
    check('the Handling UI workflow saves with no problems', saved.problems, [])
    const { runId } = await sdk.request('workflow.run', { projectId, workflowId: saved.id, worktreeId: main.id, inputs: {} })
    const runOf = async () => (await sdk.request('workflowRun.get', { projectId, runId })).run
    const shape = async () => (await runOf()).steps.map((s) => `${s.nodeId}:${s.status}${s.setAside ? ':aside' : ''}${s.manual ? `:${s.manual.action}` : ''}`)
    // The window: the workflow in Runs, this run shown
    await panel.locator(`.workflow-row[data-workflow="${saved.id}"] .ld-row-main`).click()
    await panel.locator('.wf-mode button[data-mode="runs"]').click()
    const runRow = panel.locator(`.workflow-runs .workflow-run-open[data-run="${runId}"]`)
    await runRow.waitFor()
    await runRow.click()
    const head = panel.locator('.workflow-run-head')
    const headWord = () => head.locator('strong').first().textContent().catch(() => null)
    const pausedLine = () => panel.locator('.workflow-run-paused').textContent().catch(() => '')
    const live = (id) => panel.locator(`.workflow-run-step[data-node="${id}"]:not(.set-aside)`)
    const openMenu = async (id) => {
      await live(id).locator('.wf-step-more').click()
      return live(id).locator('.wf-menu button')
    }
    check('the run waits on its Wait step, shown running', await until(headWord, 'Running'), 'Running')
    // Pause while the Wait step is still the current one: the run is pausing, not held
    await head.locator('.workflow-pause').click()
    check('Pause: the head says Paused', await until(headWord, 'Paused'), 'Paused')
    check('…the line says it pauses after this step', await until(async () => (await pausedLine()).startsWith('Pausing after this step (paused by you at '), true), true)
    check('…the button now reads Resume', await until(() => head.locator('.workflow-pause').textContent(), 'Resume'), 'Resume')
    check('…the runs list row says Paused', await until(() => runRow.locator('strong').textContent(), 'Paused'), 'Paused')
    // The current step's ⋯ menu; Retry step… asks first
    const wItems = await openMenu('w')
    check("the Wait step's menu offers Mark complete, Retry and Fail", await wItems.allTextContents(), ['Mark complete', 'Retry step…', 'Fail step…'])
    await wItems.filter({ hasText: 'Retry step' }).click()
    const wAsk = live('w').locator('.wf-step-ask')
    const retryLine = 'Retry Wait? What it is doing stops, and it runs again from the beginning.'
    check('Retry asks first', await until(() => wAsk.locator('.wf-confirm').textContent().catch(() => null), retryLine), retryLine)
    await wAsk.locator('button[data-confirm="retry"]').click()
    check('Retry: the old record is set aside, and the paused run holds before the new one', await until(shape, ['t:succeeded', 'w:cancelled:aside:retry']), ['t:succeeded', 'w:cancelled:aside:retry'])
    check('…the line says who paused it and when', await until(async () => /^Paused by you at \d\d:\d\d$/.test(await pausedLine()), true), true)
    const asideW = panel.locator('.workflow-run-step.set-aside[data-node="w"]')
    check('…the set-aside record is greyed, tagged, and says who retried it', await until(async () => [await asideW.count(), await asideW.locator('.wf-step-aside').textContent().catch(() => null), await asideW.locator('.wf-step-manual').textContent().catch(() => null)], [1, 'Set aside', '· Retried by you']), [1, 'Set aside', '· Retried by you'])
    check('…held, no record offers the step menu', await panel.locator('.wf-step-more').count(), 0)
    // Resume: the retried Wait runs again; Mark complete (one way out) is sent at once
    await head.locator('.workflow-pause').click()
    check('Resume: the retried Wait runs again', await until(shape, ['t:succeeded', 'w:cancelled:aside:retry', 'w:waiting']), ['t:succeeded', 'w:cancelled:aside:retry', 'w:waiting'])
    check('…the head reads Running, the pause line gone', await until(async () => [await headWord(), await panel.locator('.workflow-run-paused').count()], ['Running', 0]), ['Running', 0])
    await (await openMenu('w')).filter({ hasText: 'Mark complete' }).click()
    check('Mark complete on the Wait: it succeeded by hand, and the run waits on the decision', await until(shape, ['t:succeeded', 'w:cancelled:aside:retry', 'w:succeeded:complete', 'ask:waiting']), ['t:succeeded', 'w:cancelled:aside:retry', 'w:succeeded:complete', 'ask:waiting'])
    check('…its head says who did it', await until(() => live('w').locator('.wf-step-manual').textContent().catch(() => null), '· Marked complete by you'), '· Marked complete by you')
    // Mark complete… on a Request decision: which way out, by its answers' labels
    await (await openMenu('ask')).filter({ hasText: 'Mark complete…' }).click()
    const askPanel = live('ask').locator('.wf-step-ask')
    check("Mark complete… asks which way out, by the answers' labels", await until(() => askPanel.locator('button[data-port]').allTextContents(), ['Go on', 'Stop here']), ['Go on', 'Stop here'])
    await askPanel.locator('button[data-port="go"]').click()
    check('…it goes on by go and Run command fails the run', await until(async () => (await runOf()).status, 'failed', 30_000), 'failed')
    const failedRun = await runOf()
    check('…the decision is left unanswered, marked complete by go', [failedRun.steps[3].port, failedRun.steps[3].outputs?.answer ?? null, failedRun.steps[3].manual?.action ?? null], ['go', null, 'complete'])
    check('…the head says Failed', await until(headWord, 'Failed'), 'Failed')
    // Run from here on the failed command, after a fix is saved
    const w1 = (await project()).workflows.find((w) => w.id === saved.id)
    await sdk.request('workflow.save', { projectId, workflow: { ...draft('exit 0'), id: w1.id }, expectedVersion: w1.version })
    const runFromLine = `Runs again from Run command on the saved workflow (version ${w1.version + 1}). Steps from here on are set aside.`
    const shItems = await openMenu('sh')
    check('the failed record offers only Run from here', await shItems.allTextContents(), ['Run from here…'])
    await shItems.first().click()
    const shAsk = live('sh').locator('.wf-step-ask')
    check('Run from here asks first, naming the saved version', await until(() => shAsk.locator('.wf-confirm').textContent().catch(() => null), runFromLine), runFromLine)
    await shAsk.locator('button[data-confirm="runFrom"]').click()
    check('Run from here: the run succeeds on the saved version', await until(async () => {
      const r = await runOf()
      return [r.status, r.workflowVersion]
    }, ['succeeded', w1.version + 1], 30_000), ['succeeded', w1.version + 1])
    const finalShape = ['t:succeeded', 'w:cancelled:aside:retry', 'w:succeeded:complete', 'ask:succeeded:complete', 'sh:failed:aside:runFrom', 'sh:succeeded', 'end:succeeded']
    check('…the failed record is set aside and a new one ran', await until(shape, finalShape), finalShape)
    check('…the view: Succeeded, two set-aside records', await until(async () => [await headWord(), await panel.locator('.workflow-run-step.set-aside').count()], ['Succeeded', 2]), ['Succeeded', 2])
    check('…the run graph marks Run command succeeded (its set-aside failure left out)', await until(() => graph.locator('.wf-node[data-step="sh"].status-succeeded').count(), 1), 1)
    const notes = async () => panel.locator('.workflow-run-notes li').allTextContents()
    check('…the notes name each hand action', await until(async () => {
      const all = await notes()
      return ['Paused by you', 'Retried w by you', 'Resumed by you', 'Marked w complete by you', 'Marked ask complete (by go) by you'].every((n) => all.includes(n)) && all.some((n) => n.startsWith('Ran again from sh'))
    }, true), true)
  }


  check('no page errors', pageErrors, [])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
