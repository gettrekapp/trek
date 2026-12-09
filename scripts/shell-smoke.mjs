// scripts/shell-smoke.mjs — shell terminals (the built-in shell plugin) on a remote server, in its window.
//
// Run: npm run smoke:shell   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own HOME and SHELL=/bin/sh, and a fake agent. No real Claude, gh or
// network. The built app runs with a temp HOME and --user-data-dir. Checks: the plugin refuses while off and
// answers once on; a worktree Terminal from the + ▾ menu (shown, typed keys and their output, no TREK_ variable
// in its env, rename, exit code, Restart, ×); a Global Terminal (no worktree); turning the plugin off hides the
// tabs and stops the shells, on again lists them stopped, and showing one starts a fresh shell.
//
// Prints SHELL SMOKE PASS (n checks) or SHELL SMOKE FAIL and exits 0 or 1. POSIX only.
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

if (process.platform === 'win32') {
  console.log('SHELL SMOKE SKIPPED (POSIX shells only)')
  process.exit(0)
}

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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-shell-smoke-')))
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
  console.log(exitCode === 0 ? `SHELL SMOKE PASS (${checks.length} checks)` : `SHELL SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
  sdk = await connect(url, 'shell-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'shell', repositories: [{ path: repo }] })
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
    const { opened } = await window.api.openServerProject(id, pid, 'shell', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  check("the window lists the repository's worktree", await until(() => rows.count(), 1), 1)


  // ---- 3. Off by default; turned on through the SDK -------------------------------------------------
  const errCode = (p) => p.then(() => 'ok', (e) => e?.code ?? String(e))
  check('shell.list is refused while the plugin is off', await errCode(sdk.request('shell.list', { projectId })), 'BAD_REQUEST')
  await sdk.request('project.updateSettings', { projectId, settings: { plugins: { shell: { enabled: true } } } })
  check('shell.list answers once it is on', (await sdk.request('shell.list', { projectId })).terminals, [])
  const listed = async () => (await sdk.request('shell.list', { projectId })).terminals

  // ---- 4. A worktree terminal from the + ▾ menu -------------------------------------------------------
  await rows.first().click()
  const menuTerminal = win.locator('.skill-menu .plugin-menu-item:has(.skill-menu-name:text-is("Terminal"))')
  // The menu lists it once the window has the plugin on (the project's settings reach it by subscription).
  const openTerminalMenu = async (trigger) => {
    for (let i = 0; i < 50; i++) {
      await trigger.click()
      if (await menuTerminal.isVisible().catch(() => false)) return true
      await win.keyboard.press('Escape')
      await sleep(200)
    }
    return false
  }
  check('the worktree + ▾ menu offers Terminal', await openTerminalMenu(win.locator('.session-row .session-add-more')), true)
  await menuTerminal.click()
  const tab = win.locator('.session-row .session-tab.plugin-tab')
  check('a Terminal tab appears in the worktree row', await until(() => tab.count(), 1), 1)
  check('…shown', await until(() => tab.first().evaluate((el) => el.classList.contains('active')), true), true)
  check('the server runs it in the worktree', await until(async () => (await listed()).map((t) => [typeof t.worktreeId, t.status]), [['string', 'running']]), [['string', 'running']])
  const pane = win.locator('.shell-pane:visible')
  const screen = () => pane.locator('.xterm-rows').textContent().catch(() => '')
  const focusShell = () => pane.locator('.xterm-helper-textarea').focus()
  check('the pane shows core\'s terminal', await until(() => pane.locator('.plugin-terminal .xterm').count(), 1), 1)
  await focusShell()
  await win.keyboard.type('echo SHELL_OK_$((40+2))\n')
  check('typed keys reach the shell and its output shows', await until(async () => (await screen()).includes('SHELL_OK_42'), true), true)
  await win.keyboard.type('echo TREK_VARS_$(env | grep -c ^TREK_)\n')
  check('no Trek variable in its env', await until(async () => (await screen()).includes('TREK_VARS_0'), true), true)

  // ---- 5. Rename, exit, restart, close ------------------------------------------------------------------
  await tab.first().dblclick()
  const titleInput = win.locator('.session-row .plugin-tab .tab-title-input')
  await titleInput.fill('build')
  await titleInput.press('Enter')
  check('rename reaches the server', await until(async () => (await listed()).map((t) => t.title), ['build']), ['build'])
  check('…and the tab shows it', await until(() => tab.first().locator('.session-tab-title').textContent().catch(() => null), 'build'), 'build')
  await focusShell()
  await win.keyboard.type('exit 3\n')
  const ended = win.locator('.shell-pane:visible .shell-ended')
  check('an exit shows Restart', await until(() => ended.isVisible(), true), true)
  check('…with its exit code', await until(() => ended.locator('.shell-ended-text').textContent().catch(() => null), 'Shell exited (code 3)'), 'Shell exited (code 3)')
  check('…and the server says exited 3', await until(async () => (await listed()).map((t) => [t.status, t.exitCode]), [['exited', 3]]), [['exited', 3]])
  await ended.locator('button:has-text("Restart")').click()
  check('Restart runs a new shell', await until(async () => (await listed()).map((t) => t.status), ['running']), ['running'])
  check('…and the exited bar goes', await until(() => ended.count(), 0), 0)
  await focusShell()
  await win.keyboard.type('echo RESTARTED_$((1+1))\n')
  check('the new shell takes keys', await until(async () => (await screen()).includes('RESTARTED_2'), true), true)

  // ---- 5b. Unloaded while shown: the shell stops and the worktree stays unloaded -------------------------
  // The pane's automatic start never loads the worktree (that would resume its agent sessions); Start does.
  const worktreeLoaded = async () => {
    const topic = `project:${projectId}`
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot.repositories[0].worktrees[0].loaded
  }
  const worktreeId = (await listed())[0].worktreeId
  await sdk.request('worktree.unload', { projectId, worktreeId })
  const unloadedBar = win.locator('.shell-pane:visible .shell-unloaded')
  check('an unload with the shell shown says Worktree unloaded', await until(() => unloadedBar.locator('.shell-ended-text').textContent().catch(() => null), 'Worktree unloaded'), 'Worktree unloaded')
  check('…its shell is stopped', (await listed()).map((t) => t.status), ['stopped'])
  await sleep(1500)
  check('…and the worktree stays unloaded (no automatic load)', [await worktreeLoaded(), (await listed()).map((t) => t.status)], [false, ['stopped']])
  await unloadedBar.locator('button:has-text("Start")').click()
  check('Start runs a new shell', await until(async () => (await listed()).map((t) => t.status), ['running']), ['running'])
  check('…loading the worktree', await worktreeLoaded(), true)
  check('…and the bar goes', await until(() => unloadedBar.count(), 0), 0)
  await tab.first().locator('.session-tab-close').click()
  check('× closes it on the server', await until(async () => (await listed()).length, 0), 0)
  check('…and its tab goes', await until(() => tab.count(), 0), 0)

  // ---- 6. A Global terminal --------------------------------------------------------------------------
  await win.locator('.global-bar').click()
  check('the Global + ▾ menu offers Terminal', await openTerminalMenu(win.locator('.global-tabs .global-tab-more')), true)
  await menuTerminal.click()
  const globalTab = win.locator('.global-tabs .global-tab.plugin-tab')
  check('a Terminal tab appears in the Global panel', await until(() => globalTab.count(), 1), 1)
  check('…shown', await until(() => globalTab.first().evaluate((el) => el.classList.contains('active')), true), true)
  check('…running in the project root', await until(async () => (await listed()).map((t) => [t.worktreeId, t.status]), [[null, 'running']]), [[null, 'running']])
  const globalPane = win.locator('.global-terminal .shell-pane:visible')
  await globalPane.locator('.xterm-helper-textarea').focus()
  await win.keyboard.type('echo GLOBAL_OK_$((6*7))\n')
  check('the Global shell takes keys', await until(async () => ((await globalPane.locator('.xterm-rows').textContent().catch(() => '')) ?? '').includes('GLOBAL_OK_42'), true), true)

  // ---- 7. Turned off: its shell ends, its tab goes -----------------------------------------------------
  await sdk.request('project.updateSettings', { projectId, settings: { plugins: { shell: { enabled: false } } } })
  check('turning the plugin off hides its tabs', await until(() => win.locator('.plugin-tab').count(), 0), 0)
  check('…and refuses shell.list', await until(() => errCode(sdk.request('shell.list', { projectId })), 'BAD_REQUEST'), 'BAD_REQUEST')
  await sdk.request('project.updateSettings', { projectId, settings: { plugins: { shell: { enabled: true } } } })
  check('…and stopped its shell (kept, stopped)', await until(async () => (await listed()).map((t) => t.status), ['stopped']), ['stopped'])
  check('on again, its tab is back', await until(() => globalTab.count(), 1), 1)
  await globalTab.first().click()
  check('showing the stopped tab starts a fresh shell', await until(async () => (await listed()).map((t) => t.status), ['running']), ['running'])

  check('no page errors', pageErrors, [])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
