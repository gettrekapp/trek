// scripts/server-history-smoke.mjs — the project's History page on a remote server, in its window.
//
// Run: npm run smoke:server-history   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and a fake agent. No real Claude, gh or network.
// The built app runs with a temp HOME, --user-data-dir and TREK_NO_LOCAL_SERVER=1. Checks: the
// sidebar's History row above Automations; a task saved and completed, a worktree created and its
// status set through the SDK, listed at Changes with subject chips; Milestones hiding the status and
// task-created rows; the Tasks-only filter; the repository filter; a live change without a reload; the
// filters kept when the page closes; a worktree chip showing that worktree; a task chip opening Tasks.
//
// HISTORY_SMOKE_SCREENSHOT=<path.png> saves a screenshot of the page.
//
// Prints SERVER HISTORY SMOKE PASS (n checks) or SERVER HISTORY SMOKE FAIL and exits 0 or 1.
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-history-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const repo = join(serverHome, 'repos', 'app')
const repo2 = join(serverHome, 'repos', 'lib')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
for (const r of [repo, repo2]) {
  git('init', '-q', '-b', 'main', r)
  git('-C', r, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')
}

const fakeAgent = join(work, 'fake-agent.sh')
const agentPids = join(work, 'agent-pids')
const agentArgs = join(work, 'agent-args')
writeFileSync(fakeAgent, `#!/bin/sh\necho $$ >> '${agentPids}'\nprintf '%s\\n' "$*" >> '${agentArgs}'\necho "FAKE_AGENT"\nexec sleep 300\n`, { mode: 0o755 })
const configPath = join(work, 'config.json')
writeFileSync(configPath, JSON.stringify({ tokenHash, repos: [{ id: 'app', name: 'app', path: repo }, { id: 'lib', name: 'lib', path: repo2 }], llm: { providers: { claude: { command: fakeAgent } } } }))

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
// main's OS notifications are not shown.
Notification.prototype.show = function () {}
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
  for (const r of [repo, repo2]) spawnSync('git', ['-C', r, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER HISTORY SMOKE PASS (${checks.length} checks)` : `SERVER HISTORY SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
  // ---- 1. The server (gh stubbed as signed out: smokeGh.mjs), and a project on it-----------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: {
        ...process.env,
        HOME: serverHome,
        XDG_STATE_HOME: join(serverHome, '.local', 'state'),
        SHELL: '/bin/sh'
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
  sdk = await connect(url, 'server-history-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'history', repositories: [{ path: repo }, { path: repo2 }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  // ---- 1b. Changes through the SDK -----------------------------------------------------------------
  check('the welcome lists projectHistory', sdk.welcome?.capabilities.includes('projectHistory'), true)
  const snap = await project()
  const appRepoId = snap.repositories[0].id
  const libRepoId = snap.repositories[1].id
  // More than a page (100) of older entries, so the page has Load older.
  const BULK = 101
  for (let i = 0; i < BULK; i++) await sdk.request('task.save', { projectId, task: { title: `Bulk ${i}` } })
  const { id: docsTaskId } = await sdk.request('task.save', { projectId, task: { title: 'Write the docs' } })
  await sdk.request('task.setCompleted', { projectId, taskId: docsTaskId, completed: true })
  await sdk.request('worktree.create', { projectId, repoId: appRepoId, branch: 'feature-x', createBranch: true })
  const tag = snap.settings?.tags?.[0]?.id ?? 'review'
  await sdk.request('branch.setTag', { projectId, repoId: appRepoId, branch: 'feature-x', tag })
  const feedKinds = (await sdk.request('history.list', { projectId, level: 2 })).events.map((e) => e.kind)
  check('the server feed has the four changes', ['task.created', 'task.completed', 'created', 'status'].every((k) => feedKinds.includes(k)), true)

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
    const { opened } = await window.api.openServerProject(id, pid, 'history', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check("the window lists both repositories' worktrees and feature-x", await until(() => rows.count(), 3), 3)

  // ---- 3. The History page -------------------------------------------------------------------------
  check("the window's projectHistory feature follows the capability", await until(() => win.evaluate(() => window.__features().projectHistory), true), true)
  const navLabels = () => win.locator('.server-window .sidebar .sidebar-footer .sidebar-nav-row .sidebar-nav-label').allTextContents()
  await until(async () => (await navLabels()).includes('History'), true)
  const labels = await navLabels()
  check('the sidebar shows History directly above Automations', labels.indexOf('History') >= 0 && labels.indexOf('Automations') === labels.indexOf('History') + 1, true)
  const historyRow = win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("History"))')
  await historyRow.click()
  const page = win.locator('.history-page')
  check('the History page opens', await until(() => page.isVisible(), true), true)
  check('…its row is marked active', await historyRow.evaluate((el) => el.classList.contains('active')), true)
  const kinds = () => page.locator('.history-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-kind')))
  const hasKinds = async (want) => {
    const have = await kinds()
    return want.every((k) => have.includes(k))
  }
  const changes = ['task.completed', 'task.created', 'status', 'created']
  check('at Changes it lists Task completed, Task created, Status and Worktree created', await until(() => hasKinds(changes), true), true)
  check('Changes is the chosen level', await page.locator('.history-level button[aria-pressed="true"]').textContent(), 'Changes')
  const rowText = (kind) => page.locator(`.history-row[data-kind="${kind}"]`).first().locator('.history-text').textContent()
  check('the task rows read "Task completed" and "Task created"', [(await rowText('task.completed')).includes('Task completed'), (await rowText('task.created')).includes('Task created')], [true, true])
  check('the worktree rows read "Status …" and "Worktree created"', [(await rowText('status')).includes('Status'), (await rowText('created')).includes('Worktree created')], [true, true])
  const chip = (kind) => page.locator(`.history-row[data-kind="${kind}"]`).first().locator('.history-subject')
  check("a task row's chip names the task", await chip('task.completed').textContent(), 'Write the docs')
  check('…and is a task chip', await chip('task.completed').evaluate((el) => el.classList.contains('history-subject-task')), true)
  check("a worktree row's chip names the branch", await chip('status').textContent(), 'feature-x')
  check('…and is a worktree chip', await chip('status').evaluate((el) => el.classList.contains('history-subject-worktree')), true)
  check('session rows are hidden at Changes', (await kinds()).some((k) => k.startsWith('session.')), false)
  const loadOlder = page.locator('.history-more')
  check('a page of 100 rows, with Load older', [(await kinds()).length, await loadOlder.isVisible()], [100, true])
  await loadOlder.click()
  check('Load older brings the rest, and goes', await until(async () => [(await kinds()).length > 100, await loadOlder.count()], [true, 0]), [true, 0])
  check('…down to the first bulk task', await until(() => page.locator('.history-subject', { hasText: /^Bulk 0$/ }).count(), 1), 1)

  const shot = process.env.HISTORY_SMOKE_SCREENSHOT
  if (shot) await win.screenshot({ path: shot })

  // Milestones: no status or task-created rows.
  await page.locator('.history-level button', { hasText: 'Milestones' }).click()
  check('Milestones hides the status and task-created rows', await until(async () => {
    const have = await kinds()
    return have.includes('task.completed') && have.includes('created') && !have.includes('status') && !have.includes('task.created')
  }, true), true)
  check('…and marks Milestones chosen', await page.locator('.history-level button[aria-pressed="true"]').textContent(), 'Milestones')
  await page.locator('.history-level button', { hasText: 'Changes' }).click()
  await until(() => hasKinds(changes), true)

  // Tasks only: the other type chips off.
  const typeChip = (label) => page.locator('.history-types button', { hasText: label })
  for (const label of ['Worktrees', 'Automations', 'Sessions']) await typeChip(label).click()
  check('the Tasks chip alone is on', await page.locator('.history-types button[aria-pressed="true"]').allTextContents(), ['Tasks'])
  check('Tasks only shows only task rows', await until(async () => {
    const have = await kinds()
    return have.length > 0 && have.every((k) => k.startsWith('task.'))
  }, true), true)
  check('…and is marked aria-disabled', await typeChip('Tasks').getAttribute('aria-disabled'), 'true')
  await typeChip('Tasks').click({ force: true })
  check('the last chip on stays on', await page.locator('.history-types button[aria-pressed="true"]').allTextContents(), ['Tasks'])
  for (const label of ['Worktrees', 'Automations', 'Sessions']) await typeChip(label).click()
  check('every type back on', await until(() => hasKinds(changes), true), true)

  // The repository filter: the other repository has none of these.
  const repoSelect = page.locator('select[aria-label="Repository"]')
  await repoSelect.selectOption(libRepoId)
  check('another repository: nothing at this level', await until(() => page.locator('.history-empty').textContent().catch(() => null), 'Nothing at this level yet. Show everything'), 'Nothing at this level yet. Show everything')
  await repoSelect.selectOption(appRepoId)
  check("this repository: its worktree's rows, no task without a branch", await until(async () => {
    const have = await kinds()
    return have.includes('status') && have.includes('created') && !have.includes('task.created')
  }, true), true)
  check('…and a branch picker listing feature-x', (await page.locator('select[aria-label="Branch"] option').allTextContents()).includes('feature-x'), true)
  await repoSelect.selectOption('')
  check('all repositories again', await until(() => hasKinds(changes), true), true)

  // Live: a new task arrives without a reload.
  const rowsBefore = (await kinds()).length
  await sdk.request('task.save', { projectId, task: { title: 'Arrived live' } })
  check('a live change shows without a reload', await until(async () => (await page.locator('.history-subject', { hasText: 'Arrived live' }).count()) > 0, true), true)
  check('…one row more', (await kinds()).length, rowsBefore + 1)

  // The filters stay when the page closes and opens again.
  await page.locator('.history-level button', { hasText: 'Everything' }).click()
  await historyRow.click()
  check('the row closes the page', await until(() => page.isVisible(), false), false)
  await historyRow.click()
  check('the page comes back at Everything', await until(() => page.locator('.history-level button[aria-pressed="true"]').textContent(), 'Everything'), 'Everything')
  await page.locator('.history-level button', { hasText: 'Changes' }).click()
  await until(() => hasKinds(changes), true)

  // A worktree chip shows that worktree and closes the page.
  const featureId = (await project()).repositories[0].worktrees.find((w) => w.branch === 'feature-x')?.id
  check('the worktree chip is enabled', await chip('status').isEnabled(), true)
  await chip('status').click()
  check('the worktree chip closes the page and shows feature-x', await until(() => win.evaluate(() => [window.__store.getState().projectPage, window.__store.getState().activeWorktreeId]), [null, featureId]), [null, featureId])

  // A task chip opens the Tasks page.
  await historyRow.click()
  await until(() => page.isVisible(), true)
  await chip('task.completed').click()
  check('a task chip opens the Tasks page', await until(() => win.evaluate(() => window.__store.getState().projectPage), 'tasks'), 'tasks')

  check('no page errors', pageErrors, [])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
