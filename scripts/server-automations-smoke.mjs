// scripts/server-automations-smoke.mjs — Automations (scheduled prompts) on a remote server, in its window.
//
// Run: npm run smoke:server-automations   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME, a fake agent that records its arguments, and a
// clock file (TREK_SERVER_AUTOMATION_CLOCK_FILE) this script advances; ticks every second. No real
// Claude, gh or network. The built app runs with a temp HOME and --user-data-dir. Checks: validation,
// an on-time run, missed runs, the missed-runs modal, the Automations page (toggle, editor), runNow,
// the run console in the automation's detail (a renewed run's clean screen, Show console), the Global
// drawer without run tabs, delete.
// Every run reuses the automation's one run tab (a Global session with its context): the first opens
// it, the later ones renew it — the same session id, a new title, the fake agent launched again with
// the prompt. (The fake agent's one line of output settles to idle, so runs renew rather than skip.)
//
// Prints SERVER AUTOMATIONS SMOKE PASS (n checks) or SERVER AUTOMATIONS SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'

const WATCHDOG_MS = 150_000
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-automations-smoke-')))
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
writeFileSync(fakeAgent, `#!/bin/sh\necho $$ >> '${agentPids}'\nprintf '%s\\n' "$*" >> '${agentArgs}'\necho "FAKE_AGENT"\nexec sleep 300\n`, { mode: 0o755 })
const clockFile = join(work, 'clock')
const T0 = Date.UTC(2026, 0, 5, 8, 59)
const setClock = (ms) => writeFileSync(clockFile, String(ms))
setClock(T0)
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
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => command === 'sleep 300', 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER AUTOMATIONS SMOKE PASS (${checks.length} checks)` : `SERVER AUTOMATIONS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
  sdk = await connect(url, 'server-automations-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'automations', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  // ---- 1b. Automations through the SDK ----------------------------------------------------------
  check('the welcome lists automations', sdk.welcome?.capabilities.includes('automations'), true)
  const errCode = (p) => p.then(() => 'ok', (e) => e?.code ?? String(e))
  check('a cron more often than every 5 minutes is refused', await errCode(sdk.request('automation.save', { projectId, automation: { name: 'Fast', prompt: 'x', schedule: { cron: '* * * * *', tz: 'UTC' }, enabled: true } })), 'BAD_REQUEST')
  const PROMPT = 'Summarise the open worktrees'
  const { id: autoId } = await sdk.request('automation.save', { projectId, automation: { name: 'Smoke run', prompt: PROMPT, schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true } })
  const automation = async () => (await project()).automations?.find((a) => a.id === autoId)
  check('saved with lastSlot = the server clock', (await automation()).lastSlot, T0)

  // On time: 09:00:30 → the 09:00 slot runs.
  setClock(Date.UTC(2026, 0, 5, 9, 0, 30))
  const globalTitles = async () => (await project()).globalSessions.map((s) => s.title)
  /** The automation's Global sessions: [id, title] */
  const runTabs = async () => (await project()).globalSessions.filter((s) => s.context?.automationId === autoId).map((s) => [s.id, s.title])
  /** How many times the fake agent was launched with the prompt */
  const launches = () => (existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8').split('\n').filter((l) => l.includes(PROMPT)).length : 0)
  check('an on-time slot opens a Global session titled after the automation', await until(globalTitles, ['Smoke run · 09:00']), ['Smoke run · 09:00'])
  const [[tabId]] = await runTabs()
  check('it is the automation\'s run tab', (await project()).globalSessions[0].context, { kind: 'automation', automationId: autoId })
  check('its first message is the prompt', await until(launches, 1), 1)
  check('history records the run', await until(async () => (await automation()).history.map((r) => [r.trigger, r.outcome]), [['schedule', 'ran']]), [['schedule', 'ran']])

  // Asleep two hours: 09:05 … 11:00 are late at 11:02:30 (24 slots).
  setClock(Date.UTC(2026, 0, 5, 11, 2, 30))
  const missed = { since: Date.UTC(2026, 0, 5, 9, 5), count: 24 }
  check('late slots are recorded as missed, nothing started', [await until(async () => (await automation()).missed ?? null, missed), (await globalTitles()).length], [missed, 1])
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
    const { opened } = await window.api.openServerProject(id, pid, 'automations', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  await until(() => rows.count(), 1)
  // ---- 3. The missed-runs modal ------------------------------------------------------------------
  check("the window's automations feature follows the capability", await until(() => win.evaluate(() => window.__features().automations), true), true)
  const modal = win.locator('.missed-runs-modal')
  const MODAL_TEXT = 'Smoke run— missed 24 runs since 2026-01-05 09:05'
  check('the modal lists the automation and what it missed', await until(() => modal.locator('li').first().textContent().catch(() => null), MODAL_TEXT), MODAL_TEXT)
  const missedBadge = win.locator('.server-window .sidebar button[title="Automations"] .sidebar-nav-badge')
  check('the left panel flags the automation with missed runs', await until(() => missedBadge.textContent().catch(() => null), '1'), '1')
  // A busy run tab would be skipped, and the tab's pty has printed lately (it is `working` until
  // 2.5 s of quiet): wait for it to settle.
  check('the run tab is idle before Run selected', await until(async () => (await project()).globalSessions[0].status, 'idle'), 'idle')
  await modal.locator('button', { hasText: 'Run selected' }).click()
  check('Run selected runs it and clears missed', await until(async () => (await automation()).missed ?? null, null), null)
  check('and drops the flag once they are resolved', await until(() => missedBadge.count(), 0), 0)
  check('the missed run renews the same run tab, retitled', await until(runTabs, [[tabId, 'Smoke run · 11:02']]), [[tabId, 'Smoke run · 11:02']])
  check('no other Global session', (await globalTitles()).length, 1)
  check('the agent is launched again with the prompt', await until(launches, 2), 2)
  check('the modal closes', await until(() => modal.count(), 0), 0)
  check('the missed run is in the history', (await automation()).history[0].trigger, 'missed')

  // ---- 4. The Automations page----------------------------------------------------------------------
  await rows.first().click()
  const automationsRow = win.locator('.server-window .sidebar button[title="Automations"]')
  await automationsRow.click()
  const panel = win.locator('.automations-panel')
  const navCount = () => automationsRow.locator('.sidebar-nav-count').textContent()
  check('the left panel counts the automations', await until(navCount, '1'), '1')
  check('the page lists the automation with its schedule', await until(() => panel.locator('.automation-row .automation-line').first().textContent().then((t) => t?.split(' · ')[0] ?? null).catch(() => null), 'Every 5 minutes'), 'Every 5 minutes')
  await panel.locator('.automation-row input.plugin-switch').first().click()
  check('the toggle pauses it on the server', await until(async () => (await automation()).enabled, false), false)
  await panel.locator('button', { hasText: 'New automation' }).click()
  const editor = win.locator('.automation-editor')
  await editor.locator('input[type="text"]').first().fill('Morning')
  await editor.locator('textarea').fill('Plan the day')
  await editor.locator('.automation-kinds button', { hasText: 'Daily' }).click()
  await editor.locator('input[type="time"]').fill('09:30')
  await editor.locator('input.automation-tz').fill('UTC')
  await editor.locator('button', { hasText: 'Save' }).click()
  const morning = async () => (await project()).automations?.find((a) => a.name === 'Morning') ?? null
  check('the editor saves a daily automation', await until(async () => (await morning())?.schedule ?? null, { cron: '30 9 * * *', tz: 'UTC' }), { cron: '30 9 * * *', tz: 'UTC' })
  check('back to the list', await until(() => panel.locator('.automation-row').count(), 2), 2)
  // The paused "Smoke run" sorts last, so the page's selection (the first row) is now the new one.
  const selectedName = await panel.locator('.automation-row .ld-row-main[aria-current="true"] .ld-row-name').textContent()
  check('the detail shows the selected automation, its prompt and its history', [await panel.locator('.automation-detail h3').first().textContent(), await panel.locator('.automation-prompt').count(), await panel.locator('.automation-section[aria-label="History"]').count()], [selectedName, 1, 1])
  check('and counts the new one', await until(navCount, '2'), '2')

  // ---- 5. runNow and delete through the SDK ----------------------------------------------------------
  // A busy run tab would be skipped (CONFLICT): wait for the renewed agent's output to settle.
  check('the run tab settles', await until(async () => (await project()).globalSessions[0].status, 'idle'), 'idle')
  setClock(Date.UTC(2026, 0, 5, 11, 4, 10))
  const { sessionId } = await sdk.request('automation.runNow', { projectId, automationId: autoId })
  check('runNow runs it even while paused, in the same run tab', [sessionId, await runTabs()], [tabId, [[tabId, 'Smoke run · 11:04']]])
  check('runNow launches the agent again with the prompt', await until(launches, 3), 3)
  check('the history has every run', (await automation()).history.map((r) => [r.trigger, r.outcome, r.sessionId]), [['manual', 'ran', tabId], ['missed', 'ran', tabId], ['schedule', 'ran', tabId]])

  // ---- 6. The run console on the Automations page; the Global drawer without run tabs ---------------
  const RUN_TITLE = 'Smoke run · 11:04'
  const strip = win.locator('.global-tabs .global-tab .global-tab-title')
  const stripTitles = () => strip.allTextContents()
  const store = (fn) => win.evaluate(fn)
  check('the window shows the renewed run tab', await until(() => store(() => window.__store.getState().terminals[Object.keys(window.__store.getState().terminals).find((id) => window.__store.getState().terminals[id].context)]?.title ?? null), RUN_TITLE), RUN_TITLE)
  // The selected "Morning" never ran: its detail says where its console will be.
  check('an automation that never ran has no console yet', [await panel.locator('.automation-console').count(), await panel.locator('.automation-console-empty').textContent()], [0, 'No run yet. Run now starts one here.'])
  const smokeRow = panel.locator('.automation-row', { hasText: 'Smoke run' })
  await smokeRow.locator('.ld-row-main').click()
  const consoleBox = panel.locator(`.automation-console[data-session="${tabId}"]`)
  check("the selected automation's detail holds its run tab's console", await until(() => consoleBox.locator('.terminal-pane:visible').count(), 1), 1)
  // Renewed twice since this window attached (the missed run, then runNow): each renew starts a
  // clean screen, so one launch's output shows, with no "[restarted]" line from a resume.
  const screen = () => consoleBox.locator('.terminal-pane:visible .xterm-rows').textContent().catch(() => '')
  await until(async () => (await screen()).includes('FAKE_AGENT'), true)
  const shown = await screen()
  check('a renewed run console shows only the new run', [shown.split('FAKE_AGENT').length - 1, shown.includes('[restarted]')], [1, false])
  check('selecting the row leaves the keyboard focus out of the console', await win.evaluate(() => !!document.activeElement?.closest('.automation-console')), false)
  await panel.locator('.automation-history button.link-button', { hasText: 'Show console' }).first().click()
  check("the history's Show console focuses the console", await until(() => win.evaluate(() => !!document.activeElement?.closest('.automation-console')), true), true)
  check('the Automations page stays open', await until(() => store(() => window.__store.getState().projectPage), 'automations'), 'automations')

  await win.locator('.global-bar').click()
  // Its only Global tab is the run tab, which the drawer does not show: just the +, which starts a normal one.
  check('opening the drawer starts no tab: it has only its +', await until(async () => [await strip.count(), await win.locator('.global-tab-add').count()], [0, 1]), [0, 1])
  check('…and none on the server', (await project()).globalSessions.filter((s) => !s.context).length, 0)
  await win.locator('.global-tab-add').click()
  check('the + starts a normal tab beside the run tab', await until(async () => (await project()).globalSessions.filter((s) => !s.context).length, 1), 1)
  const normalTitle = await until(async () => (await stripTitles()).length, 1).then(stripTitles)
  check('the drawer has the normal tab, not the run tab', [normalTitle.length, normalTitle.includes(RUN_TITLE)], [1, false])
  check('the drawer has no Automations view toggle', await win.locator('.global-tabs .automations-tab').count(), 0)
  check("the drawer's bar counts only its normal tabs", await until(() => win.locator('.global-bar .global-hint').textContent().catch(() => null), '1 session'), '1 session')
  check('the run tab has no pane in the drawer', await win.locator(`.global-terminal .terminal-pane`).count(), 1)
  await win.locator('.global-bar').click()

  await sdk.request('automation.delete', { projectId, automationId: autoId })
  const tabs = (await project()).globalSessions.filter((s) => s.id === tabId).map((s) => [s.id, s.context ?? null])
  check('delete removes it; its tab stays, without context', [(await automation()) ?? null, tabs], [null, [[tabId, null]]])
  check("the deleted automation's tab joins the drawer, and leaves the page", await until(async () => [(await stripTitles()).includes(RUN_TITLE), await panel.locator('.automation-console').count()], [true, 0]), [true, 0])

  // ---- 7. An automation that runs a workflow (automationWorkflows) --------------------------------
  check('the welcome lists automationWorkflows', sdk.welcome?.capabilities.includes('automationWorkflows'), true)
  const wfNode = (id, kind, x, config = {}) => ({ id, kind, position: { x, y: 200 }, config })
  const flow = await sdk.request('workflow.save', {
    projectId,
    workflow: {
      name: 'Smoke flow',
      enabled: true,
      inputs: [{ key: 'note', label: 'Note', type: 'string', required: true }],
      nodes: [wfNode('trigger', 'trigger.manual', 0), wfNode('end', 'logic.end', 280)],
      edges: [{ id: 'trigger-next', from: { node: 'trigger', port: 'next' }, to: { node: 'end' } }],
      settings: { concurrency: 'parallel' }
    }
  })
  check('the workflow saves with no problems', flow.problems, [])
  const repoId = (await project()).repositories[0].id
  const flowChoice = { workflowId: flow.id, worktree: { repoId, branch: 'main' }, inputs: { note: 'from the smoke' } }
  check(
    'a workflow automation missing a required input is refused',
    await errCode(sdk.request('automation.save', { projectId, automation: { name: 'Flow run', prompt: '', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, workflow: { ...flowChoice, inputs: {} } } })),
    'BAD_REQUEST'
  )
  const { id: flowAutoId } = await sdk.request('automation.save', { projectId, automation: { name: 'Flow run', prompt: '', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, workflow: flowChoice } })
  const flowAuto = async () => (await project()).automations?.find((a) => a.id === flowAutoId)
  check('it is saved with its workflow, and no agent', [(await flowAuto())?.workflow ?? null, (await flowAuto())?.llm ?? null], [flowChoice, null])
  const globalsBefore = (await project()).globalSessions.length
  setClock(Date.UTC(2026, 0, 5, 11, 5, 20))
  const ranFlow = await until(async () => (await flowAuto())?.history.map((r) => [r.trigger, r.outcome, typeof r.workflowRunId]) ?? null, [['schedule', 'ran', 'string']])
  check('its slot starts a run of the workflow', ranFlow, [['schedule', 'ran', 'string']])
  const flowRunId = (await flowAuto())?.history[0]?.workflowRunId
  const flowRun = async () => (await sdk.request('workflowRun.get', { projectId, runId: flowRunId })).run
  check('the run succeeds', await until(async () => (await flowRun()).status, 'succeeded', 30_000), 'succeeded')
  const fr = await flowRun()
  const mainWt = (await project()).repositories[0].worktrees.find((w) => w.branch === 'main')
  check("…started by the automation, on main's worktree, with its inputs", [fr.trigger.by, fr.subject?.worktreeId === mainWt?.id, fr.inputs], ['automation', true, { note: 'from the smoke' }])
  check('…and no Global session was opened for it', (await project()).globalSessions.length, globalsBefore)
  const nowRun = await sdk.request('automation.runNow', { projectId, automationId: flowAutoId })
  check('runNow returns the workflow run it started', [typeof nowRun.workflowRunId, nowRun.sessionId ?? null], ['string', null])
  // An older client's save (every field it knows, no workflow): the workflow stays
  await sdk.request('automation.save', { projectId, automation: { id: flowAutoId, name: 'Flow run', prompt: '', schedule: { cron: '*/5 * * * *', tz: 'UTC' }, enabled: true, llm: null } })
  check("a save without the workflow field keeps it", (await flowAuto())?.workflow ?? null, flowChoice)

  const flowRow = panel.locator('.automation-row', { hasText: 'Flow run' })
  await until(() => flowRow.count(), 1)
  await flowRow.locator('.ld-row-main').click()
  const workflowSection = panel.locator('.automation-section[aria-label="Workflow"]')
  check('its detail shows the workflow on its branch, no console or prompt', await until(async () => [await workflowSection.locator('.automation-workflow').textContent().catch(() => null), await panel.locator('.automation-console, .automation-console-empty, .automation-prompt').count()], ['Smoke flow on main', 0]), ['Smoke flow on main', 0])
  await panel.locator('button.automation-edit').click()
  const doesRadio = editor.locator('[role="radiogroup"][aria-label="Does"] button[aria-checked="true"]')
  check('its editor is on Run a workflow, with the workflow, branch and input', await until(async () => [await doesRadio.textContent().catch(() => null), await editor.locator('select[aria-label="Workflow"]').inputValue().catch(() => null), await editor.locator('#workflow-input-note').inputValue().catch(() => null)], ['Run a workflow', flow.id, 'from the smoke']), ['Run a workflow', flow.id, 'from the smoke'])
  await editor.locator('#workflow-input-note').fill('edited in the app')
  await editor.locator('button', { hasText: 'Save' }).click()
  check('the editor saves the new input', await until(async () => (await flowAuto())?.workflow?.inputs ?? null, { note: 'edited in the app' }), { note: 'edited in the app' })
  await panel.locator('.automation-history button.link-button', { hasText: 'Show run' }).first().click()
  check("the history's Show run opens the run on the Workflows page", await until(() => store(() => [window.__store.getState().projectPage, window.__store.getState().workflowChosen]), ['workflows', flow.id]), ['workflows', flow.id])

  check('no page errors', pageErrors, [])
  const held = await win.evaluate(() => [JSON.stringify(window.__store.getState()), document.documentElement.outerHTML].join('\n'))
  check("the renderer's store and page never hold the server token", held.includes(token), false)
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
