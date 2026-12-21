// scripts/server-prwatch-smoke.mjs — the pull request watch (phase 5c-1) on a remote server, in its window.
//
// Run: npm run smoke:server-prwatch   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` (no `local`) runs with its own HOME, TREK_SERVER_GH pointed at a stub gh
// (the github plugin reaches it through host.testCommand and host.run)
// and TREK_SERVER_PR_POLL_MS=1000: nothing here runs the real gh or reaches GitHub. The stub answers
// `gh auth status` while a marker file exists, and `gh api graphql` (the watch's one query) with a JSON
// file this script rewrites.
// The server's agent is a fake one that lingers. The built app runs with a temp HOME and
// --user-data-dir, no Local server, and main's dialogs stubbed; the server is added as an app server,
// and the window opens a project made through the SDK. Through the DOM, the SDK and the server's MCP
// endpoint it checks:
//   - the welcome lists prWatch while gh is signed in, and the window's feature follows it;
//   - the detail pane's "Watch pull request" turns the branch's watch on (saved on the server, polled
//     at once with the linked URL); the PR chip says watching;
//   - failing checks: a prompt is queued on the worktree's newest session; main raises an OS
//     notification ("PR #12 changed", where, what changed); the worktree's notice is listed in the
//     notifications menu (worded as a notice) and its entry selects the worktree; the sidebar row
//     flags it beside its status dot; the detail pane's × clears it;
//   - watch_pull_request (MCP) turns the watch off and on;
//   - merged with no session: the notice says nothing was queued, and the watch turns itself off; its
//     OS notification is clicked (selects the worktree), and the menu's × dismisses it on the server;
//   - gh signed out: a failed poll (HTTP 401) re-checks, a new connection's welcome has no prWatch, and the open
//     window (its chip says the watch is paused) and connection follow (integrations.changed {prWatch})
//     with the window's connection staying up; signed in again, they follow back;
//   - every gh call was the sign-in check or the watch's query on the linked PR;
//   - the renderer never holds the server token; no error dialogs, console or page errors.
//
// Prints SERVER PRWATCH SMOKE PASS (n checks) or SERVER PRWATCH SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-prwatch-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })

const PR_URL = 'https://github.com/acme/app/pull/12'
const repo = join(serverHome, 'repos', 'app')
const worktree = `${repo}-feature-x`
const stubs = join(work, 'stubs')
mkdirSync(stubs)
const signedIn = join(work, 'gh-signed-in')
const prJson = join(work, 'gh-pr.json')
const ghCalls = join(work, 'gh-calls')
// gh: `auth status` while the marker exists; `api graphql` answers with gh-pr.json (exit 1 when it is gone).
// A Node script (writeFakeAgent): its sh launcher is TREK_SERVER_GH on macOS and Linux; on Windows,
// which runs no sh, the script itself is, and the server runs it with its own Node (plugins/run.ts).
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
// The answer to PR_QUERY, from the flat fields the steps vary.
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

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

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
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER PRWATCH SMOKE PASS (${checks.length} checks)` : `SERVER PRWATCH SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
        ...homeEnv(serverHome),
        XDG_STATE_HOME: join(serverHome, '.local', 'state'),
        SHELL: '/bin/sh',
        // This server's own stub, in place of the not-signed-in one smokeGh.mjs gives every smoke.
        TREK_SERVER_GH: ghStub,
        TREK_SERVER_PR_POLL_MS: '1000'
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
  check('gh answered the server’s sign-in check', await until(() => existsSync(ghCalls) && readFileSync(ghCalls, 'utf8').includes('auth status'), true), true)
  await sleep(300)
  sdk = await connect(url, 'server-prwatch-smoke')
  const sdkChanges = []
  sdk.on('event', (ev) => {
    if (ev.event === 'integrations.changed') sdkChanges.push(ev.payload)
  })
  check('the welcome lists prWatch while gh is signed in', sdk.welcome?.capabilities.includes('prWatch'), true)
  const { projectId } = await sdk.request('project.create', { name: 'prwatch', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  await sdk.request('branch.setPr', { projectId, repoId, branch: 'feature-x', pr: PR_URL })
  const featureId = (await project()).repositories[0].worktrees.find((w) => w.path === worktree).id
  const feature = async () => (await project()).repositories[0].worktrees.find((w) => w.id === featureId)
  const branchData = async () => (await project()).repositories[0].branchData['feature-x']

  // ---- 2. The app, with the server saved, and the project's window ---------------------------------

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
    const { opened } = await window.api.openServerProject(id, pid, 'prwatch', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  const rows = win.locator('.server-window .wt-row')
  await until(() => rows.count(), 2)
  check("the window's prWatch feature follows the server's capability", await until(() => win.evaluate(() => window.__features().prWatch), true), true)

  // ---- 3. Watch pull request, from the detail pane --------------------------------------------------

  const detail = win.locator('.server-window .detail')
  const featureRow = rows.filter({ hasText: 'feature-x' })
  await featureRow.click()
  await detail.locator('.detail-path', { hasText: worktree }).waitFor({ timeout: 10_000 })
  const menuItem = (name) => detail.locator('.detail-menu-item', { hasText: name })
  await detail.locator('button[title="Worktree actions"]').click()
  await menuItem('Watch pull request').click()
  check("the branch's watch is on, saved on the server", await until(async () => (await branchData())?.prWatch !== undefined, true), true)
  check('polled at once, with the linked URL', await until(() => prViews().length > 0, true), true)
  const prQuery = `api graphql -f query=${PR_QUERY} -f owner=acme -f name=app -F number=12`
  check('the first poll ran the watch’s query (gh api graphql) on the linked PR', [...new Set(prViews())], [prQuery])
  check('the PR chip says watching', await until(() => detail.locator('.chip-pr').textContent().catch(() => ''), 'PR #12 · watching'), 'PR #12 · watching')
  check('the baseline is saved: checks pending, no notice yet', [await until(async () => (await branchData())?.prWatch?.seen?.checks ?? null, 'aaa pending'), (await feature()).prNotice ?? null], ['aaa pending', null])

  // ---- 3b. The Pull request tab: the linked PR's page in a <webview> ----------------------------------
  // The PR tab's partition answers https itself (a stub page), so nothing reaches GitHub; links the
  // page opens in a new window are recorded where main hands them to the browser.

  await app.evaluate(({ session, shell }, partition) => {
    globalThis.__prLoads = []
    globalThis.__opened = []
    shell.openExternal = async (u) => void globalThis.__opened.push(u)
    session.fromPartition(partition).protocol.handle('https', (req) => {
      globalThis.__prLoads.push(req.url)
      return new Response('<!doctype html><title>Stub PR</title><div class="js-header-wrapper">GitHub</div><react-partial partial-name="global-nav-bar">repo nav</react-partial><p>stub</p>', { headers: { 'content-type': 'text/html' } })
    })
  }, 'persist:trek-pr')
  const prTabBtn = detail.locator('.panel-btn', { hasText: 'Pull request' })
  check('the tab bar has a Pull request tab beside History', await detail.locator('.session-row .panel-btn').allTextContents().then((t) => t.filter((x) => ['Notes', 'History', 'Pull request'].includes(x))), ['Notes', 'History', 'Pull request'])
  check('no webview until the tab is first opened', await detail.locator('.pr-panel webview').count(), 0)
  await prTabBtn.click()
  const prView = detail.locator('.pr-panel webview')
  check('opened: the tab is active and its panel shows', [await prTabBtn.getAttribute('class'), await detail.locator('.pr-panel').isVisible()], ['panel-btn active', true])
  check('its webview is on the PR partition, at the linked PR', [await prView.getAttribute('partition'), await prView.getAttribute('src')], ['persist:trek-pr', PR_URL])
  check('the page loads (the stub)', await until(() => prView.evaluate((el) => { try { return el.getTitle() } catch { return '' } }), 'Stub PR'), 'Stub PR')
  check("GitHub's header and repository navigation are hidden; the pull request shows", await until(() => prView.evaluate((el) => el.executeJavaScript("['.js-header-wrapper', 'react-partial', 'p'].map((q) => getComputedStyle(document.querySelector(q)).display).join()")).catch(() => ''), 'none,none,block'), 'none,none,block')
  check('the page was asked for the linked PR', await app.evaluate(() => globalThis.__prLoads), [PR_URL])
  check('the page has no Node and no preload api', await prView.evaluate((el) => el.executeJavaScript('[typeof require, typeof process, typeof window.api].join()')), 'undefined,undefined,undefined')
  const guests = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length)
  check('one guest page in main', await guests(), 1)
  await prView.evaluate((el) => el.executeJavaScript("window.open('https://github.com/acme/app/pull/12/files'); 1"))
  check("a link opening a new window goes to the browser, not a window", [await until(() => app.evaluate(() => globalThis.__opened), ['https://github.com/acme/app/pull/12/files']), await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)], [['https://github.com/acme/app/pull/12/files'], 1])
  // The renderer can't attach any other webview: another partition, or a non-https page.
  await win.evaluate(() => {
    for (const [partition, src] of [['persist:other', 'https://example.com/'], ['persist:trek-pr', 'http://example.com/'], ['', 'https://example.com/']]) {
      const el = document.createElement('webview')
      if (partition) el.setAttribute('partition', partition)
      el.setAttribute('src', src)
      el.className = 'smoke-rogue-webview'
      document.body.appendChild(el)
    }
  })
  await sleep(1500)
  check('main refuses any other webview (another partition, http, the default session)', await guests(), 1)
  await win.evaluate(() => document.querySelectorAll('.smoke-rogue-webview').forEach((el) => el.remove()))
  await prTabBtn.click()
  check('pressed again: back to the sessions; the page stays loaded', [(await prTabBtn.getAttribute('class')).trim(), await detail.locator('.pr-panel').isVisible(), await prView.count()], ['panel-btn', false, 1])
  check('the loaded page is shown (no longer hidden over the panel background)', await prView.evaluate((el) => el.classList.contains('pr-webview-pending')), false)
  check('the panel background is the app’s while a page loads, not white', await detail.locator('.pr-webview-host').evaluate((el) => getComputedStyle(el).backgroundColor !== 'rgb(255, 255, 255)'), true)
  // The PR chip: a click shows the tab; Ctrl/Cmd-click opens the PR in the browser instead.
  await detail.locator('.chip-pr').click()
  check('the PR chip shows the Pull request tab', [(await prTabBtn.getAttribute('class')).trim(), await detail.locator('.pr-panel').isVisible()], ['panel-btn active', true])
  await prTabBtn.click()
  await app.evaluate(() => { globalThis.__opened = [] })
  await detail.locator('.chip-pr').click({ modifiers: ['ControlOrMeta'] })
  check('Ctrl/Cmd-click on the chip opens the PR in the browser, the tab stays shut', [await until(() => app.evaluate(() => globalThis.__opened), [PR_URL]), (await prTabBtn.getAttribute('class')).trim()], [[PR_URL], 'panel-btn'])
  // Load in the background (a setting of this computer): selecting the worktree loads the page fresh, before the tab opens.
  await win.evaluate(() => {
    localStorage.setItem('trek.prTabPreload', '1')
    window.dispatchEvent(new StorageEvent('storage', { key: 'trek.prTabPreload' }))
  })
  await rows.filter({ hasText: 'primary' }).click()
  await detail.locator('.detail-path', { hasText: repo }).waitFor({ timeout: 10_000 })
  check('(another worktree selected: no PR page)', await detail.locator('.pr-panel webview').count(), 0)
  await app.evaluate(() => { globalThis.__prLoads = [] })
  await featureRow.click()
  await detail.locator('.detail-path', { hasText: worktree }).waitFor({ timeout: 10_000 })
  check('preload: selecting the worktree loads its PR page with the tab shut', [await until(() => app.evaluate(() => globalThis.__prLoads), [PR_URL]), await detail.locator('.pr-panel').isVisible(), (await prTabBtn.getAttribute('class')).trim()], [[PR_URL], false, 'panel-btn'])
  await win.evaluate(() => {
    localStorage.removeItem('trek.prTabPreload')
    window.dispatchEvent(new StorageEvent('storage', { key: 'trek.prTabPreload' }))
  })
  await app.evaluate(({ session }, partition) => session.fromPartition(partition).protocol.unhandle('https'), 'persist:trek-pr')

  // ---- 4. Checks fail: a prompt on the newest session, the notice in the menu and the sidebar --------

  await sdk.request('session.start', { projectId, worktreeId: featureId, title: 'Old', cols: 120, rows: 30 })
  const newest = await sdk.request('session.start', { projectId, worktreeId: featureId, title: 'Claude', cols: 120, rows: 30 })
  pr({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }] })
  const queueOf = async (sessionId) => (await feature()).sessions.find((s) => s.id === sessionId)?.queue ?? []
  const queued = await until(async () => (await queueOf(newest.sessionId)).length, 1)
  check("one prompt is queued on the worktree's newest session, none on the older", [queued, (await feature()).sessions.map((s) => s.queue.length)], [1, [0, 1]])
  check('the prompt says what failed and how to look', (await queueOf(newest.sessionId))[0].split('\n').slice(0, 2), [`Pull request #12 (${PR_URL}) changed:`, `- Checks failed: lint. Look at them with \`gh pr checks ${PR_URL}\`, fix the cause, and push.`])
  const notice = 'Checks failed — prompt queued for Claude'
  check("the worktree's notice", await until(async () => (await feature()).prNotice?.text ?? null, notice), notice)
  // main's OS notifications for the PR (the fake agents' own are left out).
  const prNotes = () => app.evaluate(() => globalThis.__notes.filter((n) => n.title.startsWith('PR #12')).map(({ title, body }) => ({ title, body })))
  const firstNote = { title: 'PR #12 changed', body: `prwatch · Remote\n${notice}` }
  check('main raises one OS notification: title and body', await until(prNotes, [firstNote]), [firstNote])
  // The entry selects the worktree: the primary is selected first.
  await rows.filter({ hasText: 'primary' }).click()
  check('(the primary worktree selected)', await until(() => detail.locator('.detail-path').textContent(), repo), repo)
  const bell = win.locator('.notif-bell')
  check('the bell counts the notice as a notice', await until(async () => /\b1 pull request notice waiting on you$/.test((await bell.getAttribute('title')) ?? ''), true), true)
  await bell.click()
  const notifItem = win.locator('.notif-menu .notif-item', { hasText: 'PR #12' })
  check('the notifications menu lists it, saying what changed', await until(() => notifItem.locator('.notif-question').textContent().catch(() => null), notice), notice)
  check('its × says Dismiss', await notifItem.locator('.notif-seen').getAttribute('title'), 'Dismiss')
  await notifItem.locator('.notif-text').click()
  check('clicking the entry selects the feature worktree', await until(() => detail.locator('.detail-path').textContent(), worktree), worktree)
  check('and closes the menu', await until(() => win.locator('.notif-menu').count(), 0), 0)
  check("the sidebar flags the worktree's row", await until(() => featureRow.locator('.wt-pr-flag').getAttribute('title').catch(() => null), notice), notice)
  check('beside its status dot, which still shows', await featureRow.locator('.wt-dot').count(), 1)
  check('the detail pane shows the notice', await until(() => detail.locator('.chip-pr-notice').textContent().catch(() => null), notice), notice)
  check('its strip has Dismiss', await detail.locator('.detail-notice .chip-dismiss').getAttribute('title'), 'Dismiss')
  await detail.locator('.detail-notice .chip-dismiss').click()
  check('its × clears the notice on the server', await until(async () => (await feature()).prNotice ?? null, null), null)
  check('and the row is no longer flagged', await until(() => featureRow.locator('.wt-pr-flag').count(), 0), 0)

  // ---- 5. watch_pull_request (MCP) --------------------------------------------------------------------

  const mcpFile = join(data, 'mcp', `${projectId}.json`)
  const mcp = (await until(() => existsSync(mcpFile), true)) && JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers['trek-dev']
  let rpcId = 1
  const rpc = async (method, params) => {
    const res = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', ...mcp.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }) })
    return res.json()
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } })
  const tool = async (name, args) => {
    const body = await rpc('tools/call', { name, arguments: args })
    const text = body.result?.content?.[0]?.text ?? ''
    try {
      return { isError: body.result?.isError === true, value: JSON.parse(text) }
    } catch {
      return { isError: body.result?.isError === true, value: text }
    }
  }
  check('watch_pull_request off', (await tool('watch_pull_request', { worktree: 'feature-x', watch: false })).value, { branch: 'feature-x', pullRequest: PR_URL, watching: false })
  check('the chip follows: no longer watching', await until(() => detail.locator('.chip-pr').textContent().catch(() => ''), 'PR #12'), 'PR #12')
  check('watch_pull_request on', (await tool('watch_pull_request', { worktree: 'feature-x' })).value, { branch: 'feature-x', pullRequest: PR_URL, watching: true })
  check('list_worktrees says it is watched', (await tool('list_worktrees', {})).value.find((w) => w.branch === 'feature-x')?.watchingPullRequest, true)
  check('the new watch took its baseline (the failure already reported is not reported again)', await until(async () => (await branchData())?.prWatch?.seen?.checks ?? null, 'aaa failing'), 'aaa failing')
  check('still one prompt queued', await queueOf(newest.sessionId).then((q) => q.length), 1)

  // ---- 6. Merged, with no session left: a new session takes the prompt, and the watch ends ---------

  for (const s of (await feature()).sessions) await sdk.request('session.close', { projectId, sessionId: s.id })
  pr({ state: 'MERGED' })
  const merged = 'Merged — prompt sent to a new session, PR #12'
  check('merged with no session: a new session is started for it', await until(async () => (await feature()).prNotice?.text ?? null, merged), merged)
  check('the worktree has that one session, titled for the PR', await until(async () => (await feature()).sessions.map((s) => s.title), ['PR #12']), ['PR #12'])
  check('the watch turned itself off; the PR stays linked', await branchData(), { pr: PR_URL })
  check("the window has it, by the worktree's id", await until(() => win.evaluate((id) => window.__store.getState().project?.repositories[0].worktreePrNotices?.[id] ?? null, featureId), merged), merged)
  const mergedNote = { title: 'PR #12 changed', body: `prwatch · Remote\n${merged}` }
  check('main raises its OS notification', await until(async () => (await prNotes())[1] ?? null, mergedNote), mergedNote)
  // Its click selects the worktree, as the menu's entry does.
  await rows.filter({ hasText: 'primary' }).click()
  await until(() => detail.locator('.detail-path').textContent(), repo)
  await app.evaluate(() => globalThis.__notes.filter((n) => n.title.startsWith('PR #12'))[1].n.emit('click'))
  check('clicking the notification selects the feature worktree', await until(() => detail.locator('.detail-path').textContent(), worktree), worktree)
  await win.locator('.notif-bell').click()
  const mergedItem = win.locator('.notif-menu .notif-item', { hasText: 'PR #12' })
  check('the menu lists it', await until(() => mergedItem.locator('.notif-question').textContent().catch(() => null), merged), merged)
  await mergedItem.locator('.notif-seen').click()
  check("the menu's × dismisses it on the server", await until(async () => (await feature()).prNotice ?? null, null), null)
  check('and the menu no longer lists it', await until(() => mergedItem.count(), 0), 0)
  await win.keyboard.press('Escape')

  // ---- 7. gh signed out: a failed poll re-checks, and a new welcome has no prWatch ------------------

  pr()
  await sdk.request('branch.setPrWatch', { projectId, repoId, branch: 'feature-x', watch: true })
  await until(async () => (await branchData())?.prWatch?.seen?.checks ?? null, 'aaa pending')
  check('(the chip says watching again)', await until(() => detail.locator('.chip-pr').textContent().catch(() => ''), 'PR #12 · watching'), 'PR #12 · watching')
  // The window's connection status, from here on: a reconnect would show as a change.
  await win.evaluate(() => {
    window.__links = []
    window.__store.subscribe((st, prev) => {
      if (st.serverLink !== prev.serverLink) window.__links.push(st.serverLink)
    })
  })
  const sdkStatus = []
  const offStatus = sdk.on('status', (c) => sdkStatus.push(c.status ?? c))
  let sdkWelcomes = 0
  const offWelcome = sdk.on('welcome', () => sdkWelcomes++)
  rmSync(signedIn)
  rmSync(prJson)
  const after = await until(async () => {
    const c = await connect(url, 'server-prwatch-smoke-2')
    const has = c.welcome?.capabilities.includes('prWatch')
    c.close()
    return has
  }, false)
  check("gh signed out: a new connection's welcome has no prWatch", after, false)
  const refused = await sdk.request('branch.setPrWatch', { projectId, repoId, branch: 'feature-x', watch: true }).then(() => null, (e) => e.code)
  check('turning a watch on is refused then (TOOL_ERROR); the one on stays', [refused, (await branchData())?.prWatch !== undefined], ['TOOL_ERROR', true])
  // Pushed (integrations.changed {prWatch}): the open window and connection follow without reconnecting.
  check("the open window's PR watch goes away", await until(() => win.evaluate(() => window.__features().prWatch), false), false)
  check('the chip says the watch is paused', await until(() => detail.locator('.chip-pr').textContent().catch(() => ''), 'PR #12 · watch paused — gh isn\'t signed in'), 'PR #12 · watch paused — gh isn\'t signed in')
  check("and the open SDK connection's capabilities follow", sdk.welcome.capabilities.includes('prWatch'), false)
  pr()
  writeFileSync(signedIn, '')
  check('gh signed in again: the open window shows it again (the next sign-in check)', await until(() => win.evaluate(() => window.__features().prWatch), true), true)
  check('and its chip says watching', await until(() => detail.locator('.chip-pr').textContent().catch(() => ''), 'PR #12 · watching'), 'PR #12 · watching')
  check("all without a reconnect: the window's connection never left connected", [await win.evaluate(() => window.__links), await win.evaluate(() => window.__store.getState().serverLink)], [[], 'connected'])
  offStatus()
  offWelcome()
  check('nor the SDK connection: no status change and no new welcome', [sdk.status, sdkStatus, sdkWelcomes], ['connected', [], 0])
  check('the open SDK connection heard integrations.changed once each way: off, then on', sdkChanges.filter((c) => 'prWatch' in c), [{ prWatch: false }, { prWatch: true }])
  // Server label detection asks `gh --version` (read-only) at start: not a call about the PR.
  const ghLines = readFileSync(ghCalls, 'utf8').trim().split('\n').filter((l) => l !== '--version')
  check('every gh call, start to end, was the sign-in check or the watch’s query on the linked PR', [...new Set(ghLines)].sort(), ['auth status --hostname github.com', prQuery].sort())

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
