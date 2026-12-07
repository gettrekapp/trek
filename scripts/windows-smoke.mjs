// scripts/windows-smoke.mjs — one window per project, on the Local server (4e).
//
// Run: npm run smoke:windows   (builds the app with out/server, then runs this script)
//
// The built app runs with a temp HOME (its supervisor starts the run's own Local server, in
// ~/.config/trek-server/local-dev, which outlives each quit as it does for a user) and one temp
// --user-data-dir across four launches, with window restore on: restore is under test. Three
// projects (alpha, beta, gamma) are made on Local through the SDK. It checks:
//   - an empty window takes a project; a second project opens in a window of its own; opening a
//     project another window holds focuses it (main's win.focus() on alpha's) and adds no window;
//   - each window shows only its own project's sessions and their output;
//   - each project's MCP token (the server's per-project config) lists its own worktrees only;
//   - closing a window asks nothing, and its session keeps running on the server (its agent alive);
//   - New Window starts empty;
//   - File → New Project… and Open on Server… (the menu's own items): in an empty window, its view
//     there and no new window; in a project window, exactly one new window on the view; in an empty
//     window still loading, the view once it has loaded (main hands it over at boot, sends nothing);
//   - Window → Arrange Windows tiles the windows over the display's work area, and a second run
//     moves nothing; a window can be as small as 480x320, with no horizontal overflow;
//   - Window → Pin Window Here pins beta to its snapped spot (window-layouts.json has it), Snap Back
//     returns it after it has moved, Unpin Window takes a pin away; after a relaunch beta opens at
//     its pin even though it was moved before quitting;
//   - a hidden sidebar (its button, and View → Toggle Sidebar's channel) is recorded with its
//     window and is still hidden after a relaunch and a reload;
//   - File → Toggle Global Panel's channel (toggle-global-panel) opens and closes the Global panel;
//   - quit and relaunch: both windows come back on their projects, alpha with its size; the
//     target survives a reload; a window on a server entry that does not exist comes back on its
//     target, shows Server removed, keeps the target across a reload and is recorded again;
//   - a window never loads a foreign page, the api stays, http(s) links go to the browser and
//     other schemes are dropped, window.open adds no window;
//   - the open windows are recorded at quit;
//   - Window → Duplicate Window opens a second window on alpha ("alpha — 2"), which shows alpha
//     and its session; Opening alpha again focuses one of its windows and adds none; the second
//     window pins to its own spot (a pin with slot 1) without moving alpha's; after a relaunch both
//     come back (open-windows.json has alpha at slots 0 and 1), "alpha — 2" at its pin;
//   - Duplicate Window on an empty window adds none;
//   - no error dialogs (main's dialogs are stubbed), no console or page errors.
//
// Prints WINDOWS SMOKE PASS (n checks) or WINDOWS SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { alive, closeApp, localTeardown, makeFinish } from './smokeTeardown.mjs'
import { SMOKE_SHELL, writeShellRc, homeEnv, smokeLocalProfile } from './smokeShell.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'
import { writeFakeAgent } from './fakeAgent.mjs'

const WATCHDOG_MS = 330_000

const checks = []
const failedChecks = []
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  checks.push(ok)
  if (!ok) failedChecks.push(name)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}`)
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const until = async (fn, expected, ms = 15_000) => {
  const deadline = Date.now() + ms
  let value = await fn()
  while (JSON.stringify(value) !== JSON.stringify(expected) && Date.now() < deadline) {
    await sleep(200)
    value = await fn()
  }
  return value
}

const root = fileURLToPath(new URL('..', import.meta.url))
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-windows-smoke-')))
const home = join(work, 'home')
const userData = join(work, 'user-data')
const profile = smokeLocalProfile(home, 'dev')
const logPath = join(profile, 'server.log')
const agentPids = join(work, 'agent-pids')
// From here on, the work dir goes on exit, whatever throws (the fixtures below included).
const { info, teardown } = localTeardown({ root, home, work, agentPids, isAgent: (command) => command.includes(work) })
mkdirSync(profile, { recursive: true })
writeShellRc(home)
// Each agent records its pid and its worktree ("<pid> <path>"), so a session's process can be found.
const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  [
    "import { appendFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    `appendFileSync(${JSON.stringify(agentPids)}, process.pid + ' ' + process.env.TREK_WORKTREE_PATH + '\\n')`,
    "console.log('FAKE_AGENT ' + process.env.TREK_WORKTREE_PATH)",
    "createInterface({ input: process.stdin }).on('line', (line) => console.log('GOT:' + line)).on('close', () => process.exit(0))"
  ].join('\n')
)
writeFileSync(join(profile, 'config.json'), JSON.stringify({ repos: [], llm: { providers: { claude: { command: fakeAgent } } } }))
const makeRepo = (name) => {
  const repo = join(work, 'repos', name)
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=s', '-c', 'user.email=s@s', 'commit', '--allow-empty', '-q', '-m', 'init'])
  return repo
}
const repos = { alpha: makeRepo('alpha'), beta: makeRepo('beta'), gamma: makeRepo('gamma') }

// Main's message boxes: recorded, and answered with their confirm button (index 1).
const mainStub = join(work, 'main-stub.cjs')
writeFileSync(
  mainStub,
  `const { dialog } = require('electron')
globalThis.__dialogs = []
dialog.showMessageBox = async (...args) => {
  const o = args.find((a) => a && typeof a === 'object' && 'message' in a) ?? {}
  globalThis.__dialogs.push({ type: o.type ?? null, message: o.message, detail: o.detail ?? null })
  return { response: o.type === 'error' ? 0 : 1, checkboxChecked: false }
}
`
)

const env = { ...process.env, ...homeEnv(home), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'), ...(SMOKE_SHELL ? { SHELL: SMOKE_SHELL } : {}), TREK_NO_UPDATE_CHECK: '1' }
delete env.TREK_NO_LOCAL_SERVER
delete env.TREK_NO_WINDOW_RESTORE
delete env.TREK_LOCAL_PROFILE
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
const pageErrors = []
const watch = (page) => {
  page.on('pageerror', (e) => pageErrors.push(`PAGEERROR: ${String(e)}`))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
}
const launch = async () => {
  const launched = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  launched.on('window', watch)
  return launched
}

let app = null
let sdk = null
let exitCode = 1
/** Error dialogs across every launch: each launch's stub starts a new list. */
const errorBoxes = []
const collectDialogs = async () => {
  if (app) errorBoxes.push(...(await app.evaluate(() => globalThis.__dialogs).catch(() => [])).filter((d) => d.type === 'error'))
}
const finish = makeFinish({
  getApp: () => app,
  beforeClose: () => sdk?.close(),
  teardown: () => teardown(),
  report: (reason) => {
    const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
    const code = reason ? 1 : exitCode
    console.log(code === 0 ? `WINDOWS SMOKE PASS (${checks.length} checks)` : `WINDOWS SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
    return code
  }
})
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

/** The project a page shows (its server target's project id), or null for an empty window. */
const targetOf = (page) => page.evaluate(() => window.__store?.getState().serverWindow?.projectId ?? null).catch(() => undefined)
const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
/** The page showing `projectId`: a new window takes a moment to load. */
const pageFor = async (projectId) => {
  for (let i = 0; i < 80; i++) {
    for (const page of app.windows()) if (!page.isClosed() && (await targetOf(page)) === projectId) return page
    await sleep(250)
  }
  throw new Error(`No window for project ${projectId}`)
}
/** Opens a server project from `page`, as the start screen does; true when `page` took it. */
const openIn = (page, projectId, name) =>
  page.evaluate(async ({ projectId, name }) => {
    const { opened } = await window.api.openServerProject('local', projectId, name, 'Local')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: 'local', projectId })
    return opened
  }, { projectId, name })
const closeByTitle = (title) => app.evaluate(({ BrowserWindow }, title) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === title)?.close(), title)

try {
  app = await launch()
  const first = await app.firstWindow()
  await first.waitForLoadState('domcontentloaded')
  const local = (await until(() => !!info(), true, 20_000)) && info()
  if (!local) throw new Error(`no local.json; server.log:\n${existsSync(logPath) ? readFileSync(logPath, 'utf8') : '(none)'}`)
  sdk = new ServerConnection({ url: `ws://127.0.0.1:${local.port}`, token: local.token, createSocket: globalSocketFactory, client: 'windows-smoke' })
  sdk.connect()
  if ((await until(() => sdk.status, 'connected', 10_000)) !== 'connected') throw new Error(`the SDK never connected to the Local server (${sdk.status})`)
  const ids = {}
  for (const [name, path] of Object.entries(repos)) {
    await sdk.request('server.addRepo', { path })
    ids[name] = (await sdk.request('project.create', { name, repositories: [{ path }] })).projectId
  }
  const snapshotOf = async (projectId) => {
    const topic = `project:${projectId}`
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const mainOf = async (projectId) => (await snapshotOf(projectId)).repositories[0].worktrees.find((w) => w.isMain)

  // ---- Opening -----------------------------------------------------------------------------------

  check('an empty window takes a project', await openIn(first, ids.alpha, 'alpha'), true)
  const a = first
  check('a second project goes elsewhere', await openIn(a, ids.beta, 'beta'), false)
  check('in a window of its own', await until(windowCount, 2), 2)
  const b = await pageFor(ids.beta)
  check('the first window keeps alpha', await targetOf(a), ids.alpha)
  // Main's focusWindow calls win.focus(): recorded by the window's title. The OS may not give an
  // app run by a test focus, so the call is what is checked, and the focused window when it has one.
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__focusCalls = []
    const focus = BrowserWindow.prototype.focus
    BrowserWindow.prototype.focus = function (...args) {
      globalThis.__focusCalls.push(this.getTitle())
      return focus.apply(this, args)
    }
  })
  check('opening alpha from beta’s window focuses alpha’s', [await openIn(b, ids.alpha, 'alpha'), await until(() => app.evaluate(() => globalThis.__focusCalls), ['alpha'])], [false, ['alpha']])
  const focusedTitle = await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.getTitle() ?? null), 'alpha', 3000)
  if (focusedTitle !== 'alpha') console.log(`note: the OS reports ${JSON.stringify(focusedTitle)} focused (no focus for a test-run app); the focus call is checked`)
  // openServerTarget creates any new window before its IPC reply: the count is final once openIn resolved.
  check('and adds no window', await windowCount(), 2)

  // ---- Each window shows only its own sessions ---------------------------------------------------

  const start = async (projectId) =>
    (await sdk.request('session.start', { projectId, worktreeId: (await mainOf(projectId)).id, cols: 80, rows: 24 })).sessionId
  const sa = await start(ids.alpha)
  const sb = await start(ids.beta)
  const sessionsIn = (page) => page.evaluate(() => Object.keys(window.__store.getState().terminals).sort())
  check("alpha's window lists alpha's session only", await until(() => sessionsIn(a), [sa]), [sa])
  check("beta's window lists beta's session only", await until(() => sessionsIn(b), [sb]), [sb])
  const shown = (page, id) => page.evaluate((id) => window.__terminals.readTerminal(id, 50) ?? '', id)
  check("alpha's terminal shows alpha's agent, not beta's", await until(async () => { const t = await shown(a, sa); return t.includes(repos.alpha) && !t.includes(repos.beta) }, true), true)
  check("beta's terminal shows beta's agent, not alpha's", await until(async () => { const t = await shown(b, sb); return t.includes(repos.beta) && !t.includes(repos.alpha) }, true), true)
  // What each showed, should either check fail.
  for (const [name, page, id] of [['alpha', a, sa], ['beta', b, sb]]) {
    const t = await shown(page, id)
    if (!t.includes(repos[name])) console.log(`  ${name}'s terminal: ${JSON.stringify(t.slice(-600))} (looked for ${JSON.stringify(repos[name])})`)
  }

  // ---- Each project's MCP token reaches its own project -------------------------------------------

  const filesUnder = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)])) : [])
  const mcpList = async (projectId) => {
    const config = filesUnder(home).find((f) => basename(f) === `${projectId}.json` && basename(dirname(f)) === 'mcp')
    const { url, headers } = JSON.parse(readFileSync(config, 'utf8')).mcpServers['trek-dev']
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_worktrees', arguments: {} } })
    })
    // The tool's answer is JSON in a text part: its worktrees' paths, parsed (a raw substring match
    // misses a Windows path, whose backslashes JSON escapes).
    const answer = await res.json()
    let paths = null
    try {
      paths = JSON.parse(answer.result.content[0].text).map((w) => w.path)
    } catch {}
    return { config, paths, raw: JSON.stringify(answer).slice(0, 600) }
  }
  const mcpA = await mcpList(ids.alpha)
  const mcpB = await mcpList(ids.beta)
  check('each project has its own MCP config', mcpA.config !== mcpB.config, true)
  check("alpha's token lists alpha's worktrees, not beta's", [mcpA.paths?.includes(repos.alpha) ?? null, mcpA.paths?.includes(repos.beta) ?? null], [true, false])
  check("beta's token lists beta's worktrees, not alpha's", [mcpB.paths?.includes(repos.beta) ?? null, mcpB.paths?.includes(repos.alpha) ?? null], [true, false])
  for (const [name, m] of [['alpha', mcpA], ['beta', mcpB]]) if (!m.paths?.includes(repos[name])) console.log(`  ${name}'s token listed: ${JSON.stringify(m.paths)} (${m.raw})`)

  // ---- Closing a window ------------------------------------------------------------------------------

  await openIn(a, ids.gamma, 'gamma')
  const c = await pageFor(ids.gamma)
  const sc = await start(ids.gamma)
  await until(() => sessionsIn(c), [sc])
  await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).includes('gamma')), true)
  // gamma's agent: the pid its script recorded, with gamma's worktree.
  const agentOf = (repo) => Number((existsSync(agentPids) ? readFileSync(agentPids, 'utf8') : '').split('\n').find((l) => l.endsWith(` ${repo}`))?.split(' ')[0] ?? 0)
  await until(() => agentOf(repos.gamma) > 0, true)
  const gammaAgent = agentOf(repos.gamma)
  check("gamma's agent runs, before the close", gammaAgent > 0 && alive(gammaAgent), true)
  await closeByTitle('gamma')
  check('closing a window asks nothing and removes it', [await until(windowCount, 2), (await app.evaluate(() => globalThis.__dialogs)).length], [2, 0])
  // Nothing to wait for: the window is gone, and what would end the session (the server seeing
  // its client leave) leaves no trace. 3 s is well past the socket's close and any reaction to it.
  await sleep(3000)
  const gammaSession = (await mainOf(ids.gamma)).sessions.find((s) => s.id === sc)
  check('its session keeps running on the server, its agent alive', [!!gammaSession?.ptyId, gammaSession?.status === 'exited' ? 'exited' : 'running', alive(gammaAgent)], [true, 'running', true])

  // ---- New Window --------------------------------------------------------------------------------------

  const before = await windowCount()
  await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu().items.find((i) => i.label === 'File')
    file.submenu.items.find((i) => i.label === 'New Window').click()
  })
  await until(windowCount, before + 1)
  // The one page that is neither alpha's nor beta's.
  let blank = null
  for (let i = 0; i < 60 && !blank; i++) {
    blank = app.windows().find((page) => !page.isClosed() && page !== a && page !== b) ?? null
    if (!blank) await sleep(250)
  }
  if (!blank) throw new Error('New Window opened no page')
  await blank.waitForLoadState('domcontentloaded')
  await blank.locator('.start-screen').waitFor({ timeout: 10_000 })
  check('New Window starts empty, at the start screen', await targetOf(blank), null)
  const closedBlank = await blank.close().then(() => true, (err) => String(err))
  check('and closes', [closedBlank, await until(windowCount, before)], [true, before])

  // ---- File → New Project… and Open on Server… -------------------------------------------------------
  // The real menu items, clicked in main. They act on the focused window, and the OS may not give an
  // app run by a test focus: BrowserWindow.getFocusedWindow answers the window each check names.

  /**
   * Clicks a File-menu item with the `focus` window focused (by title; 'empty': the one window that is
   * neither alpha nor beta), all in one main turn, and returns the window count after. 'new' first
   * clicks New Window and focuses that window, its renderer not loaded yet, counting the menu:*
   * messages main sends it.
   */
  const clickFile = (label, focus) =>
    app.evaluate(({ BrowserWindow, Menu }, { label, focus }) => {
      const file = Menu.getApplicationMenu().items.find((i) => i.label === 'File')
      const item = (l) => file.submenu.items.find((i) => i.label === l)
      let target
      if (focus === 'new') {
        item('New Window').click()
        target = BrowserWindow.getAllWindows().reduce((a, b) => (a.id > b.id ? a : b))
        globalThis.__menuSends = 0
        const send = target.webContents.send.bind(target.webContents)
        target.webContents.send = (channel, ...args) => {
          if (String(channel).startsWith('menu:')) globalThis.__menuSends++
          return send(channel, ...args)
        }
      } else if (focus === 'empty') target = BrowserWindow.getAllWindows().find((w) => !['alpha', 'beta'].includes(w.getTitle()))
      else target = BrowserWindow.getAllWindows().find((w) => w.getTitle() === focus)
      const real = BrowserWindow.getFocusedWindow
      BrowserWindow.getFocusedWindow = () => target
      try {
        item(label).click()
      } finally {
        BrowserWindow.getFocusedWindow = real
      }
      return BrowserWindow.getAllWindows().length
    }, { label, focus })
  /** The one open page that is not in `known`: a new window takes a moment to load. */
  const pageOtherThan = async (known) => {
    for (let i = 0; i < 60; i++) {
      const page = app.windows().find((p) => !p.isClosed() && !known.includes(p))
      if (page) return page
      await sleep(250)
    }
    throw new Error('no new window')
  }
  const NEW_VIEW = '.new-project'
  const CONNECT_VIEW = '.connect-server:not(.new-project)'
  const shows = (page, selector) => page.locator(selector).waitFor({ timeout: 10_000 }).then(() => true, () => false)

  // From an empty window: the view in that window, no new one.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find((i) => i.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
  const empty = await pageOtherThan([a, b])
  await empty.waitForLoadState('domcontentloaded')
  await empty.locator('.start-screen').waitFor({ timeout: 10_000 })
  check('File → New Project… in an empty window shows New Project there, and opens no window', [await clickFile('New Project…', 'empty'), await shows(empty, NEW_VIEW)], [before + 1, true])
  check('File → Open on Server… in an empty window shows the servers there, and opens no window', [await clickFile('Open on Server…', 'empty'), await shows(empty, CONNECT_VIEW), await empty.locator(NEW_VIEW).count()], [before + 1, true, 0])
  await empty.close()
  await until(windowCount, before)

  // From a project window: one new window, on the view.
  for (const [label, selector, other] of [['New Project…', NEW_VIEW, CONNECT_VIEW], ['Open on Server…', CONNECT_VIEW, NEW_VIEW]]) {
    const count = await clickFile(label, 'alpha')
    const opened = await pageOtherThan([a, b])
    check(`File → ${label} in a project window opens one window, on that view`, [count, await shows(opened, selector), await opened.locator(other).count(), await targetOf(opened), await targetOf(a)], [before + 1, true, 0, null, ids.alpha])
    await opened.close()
    await until(windowCount, before)
  }

  // An empty window whose renderer is still loading: the view is handed over at boot, not sent (and lost).
  const loadingCount = await clickFile('New Project…', 'new')
  const loading = await pageOtherThan([a, b])
  check('File → New Project… in a window still loading shows New Project there once loaded, sent nothing, opened no other window', [loadingCount, await shows(loading, NEW_VIEW), await app.evaluate(() => globalThis.__menuSends)], [before + 1, true, 0])
  await loading.close()
  check('and the menu windows close', await until(windowCount, before), before)

  // ---- Arrange Windows, and the minimum size ---------------------------------------------------------------

  const arrange = () =>
    app.evaluate(({ BrowserWindow, Menu, screen }) => {
      Menu.getApplicationMenu().items.flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === 'Arrange Windows').click()
      const area = screen.getPrimaryDisplay().workArea
      const tiles = BrowserWindow.getAllWindows().map((w) => w.getBounds()).sort((a, b) => a.y - b.y || a.x - b.x)
      return { area, tiles }
    })
  // A third window (an empty one), so the grid has more than one row or column to get right.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find((i) => i.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
  const third = await pageOtherThan([a, b])
  await third.waitForLoadState('domcontentloaded')
  await third.locator('.start-screen').waitFor({ timeout: 10_000 })
  const arranged = await arrange()
  check('Arrange Windows tiles all three windows', arranged.tiles.length, 3)
  const inside = (t, area) => t.x >= area.x && t.y >= area.y && t.x + t.width <= area.x + area.width && t.y + t.height <= area.y + area.height
  check('Arrange Windows keeps every window inside the work area', arranged.tiles.map((t) => inside(t, arranged.area)), arranged.tiles.map(() => true))
  // Tiles that fit above the minimum abut (their areas add up to the work area's); a small CI
  // screen may need them at the minimum, overlapping (then they add up to more).
  const tiled = arranged.tiles.reduce((sum, t) => sum + t.width * t.height, 0)
  const fits = arranged.tiles.every((t) => t.width > 480 && t.height > 320)
  check(`the ${arranged.tiles.length} windows fill the ${arranged.area.width}x${arranged.area.height} work area`, fits ? tiled === arranged.area.width * arranged.area.height : tiled >= arranged.area.width * arranged.area.height, true)
  check('no two windows share a position', new Set(arranged.tiles.map((t) => `${t.x},${t.y}`)).size, arranged.tiles.length)
  // Three windows: two share a row and the third has a row of its own (or, on a portrait display, the same in columns).
  check('in two rows, one of two windows', [new Set(arranged.tiles.map((t) => t.y)).size, new Set(arranged.tiles.map((t) => t.x)).size], [2, 2])
  check('arranging again moves nothing', (await arrange()).tiles, arranged.tiles)
  // A window with no project has no sidebar to hide: the toggle leaves its state alone, so a
  // project opened in it later shows its sidebar.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() !== 'alpha' && w.getTitle() !== 'beta').webContents.send('menu:toggle-sidebar'))
  await sleep(300)
  check('Toggle Sidebar does nothing in a window with no project', await third.evaluate(() => window.__store.getState().sidebarHidden), false)
  await third.close()
  await until(windowCount, before)

  const small = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'alpha')
    win.setSize(300, 200) // under the minimum: the window stops at it
    return win.getSize()
  })
  check('a window can be as small as 480x320, and no smaller', small, [480, 320])
  const alphaPage = await pageFor(ids.alpha)
  // The page clips what overflows it (html, body and #root hide overflow), so the panes' own
  // right edges are measured, not the page's scroll width.
  const rightEdges = () => alphaPage.evaluate(() => ['.workspace', '.sidebar', '.detail'].map((sel) => Math.round(document.querySelector(sel).getBoundingClientRect().right) <= window.innerWidth))
  check('its workspace, sidebar and detail end inside it', await until(rightEdges, [true, true, true], 5000), [true, true, true])
  // The stylesheet's cap on a modal, on a modal of this page's own classes (no flow opens one here).
  const modalFits = await alphaPage.evaluate(() => {
    const backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop'
    const modal = backdrop.appendChild(document.createElement('div'))
    modal.className = 'modal'
    document.body.appendChild(backdrop)
    const { left, right, width } = modal.getBoundingClientRect()
    backdrop.remove()
    return [Math.round(width), left >= 0 && right <= window.innerWidth, window.innerWidth]
  })
  // The cap is 32px under the page's width: 448 of a 480 window where the frame takes no width
  // (macOS, Linux); on Windows the frame's borders take some of the 480 (innerWidth is less).
  check('a modal is capped to the window (448 of 480 wide) and sits inside it', modalFits.slice(0, 2), [modalFits[2] - 32, true])

  // ---- Pins and Snap Back ----------------------------------------------------------------------------------

  const windowMenu = (label, title) =>
    app.evaluate(({ BrowserWindow, Menu }, { label, title }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === title)
      const item = Menu.getApplicationMenu().items.flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === label)
      item.click(undefined, win, win?.webContents)
    }, { label, title })
  const boundsOf = (title) => app.evaluate(({ BrowserWindow }, title) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === title)?.getBounds() ?? null, title)
  const moveBy = (title, dx, dy) =>
    app.evaluate(({ BrowserWindow }, { title, dx, dy }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === title)
      const b = win.getBounds()
      win.setBounds({ ...b, x: b.x + dx, y: b.y + dy })
    }, { title, dx, dy })
  const layoutsPath = join(userData, 'window-layouts.json')
  const pinsOnFile = () => (existsSync(layoutsPath) ? JSON.parse(readFileSync(layoutsPath, 'utf8')).setups.flatMap((s) => s.pins.map((p) => p.target.projectId)).sort() : [])

  check(
    'the Window menu has Pin Window Here, Unpin Window and Snap Back',
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.flatMap((i) => i.submenu?.items ?? []).map((i) => i.label).filter((l) => ['Pin Window Here', 'Unpin Window', 'Snap Back'].includes(l))),
    ['Pin Window Here', 'Unpin Window', 'Snap Back']
  )
  await windowMenu('Pin Window Here', 'beta')
  check('Pin Window Here records beta’s pin', await until(pinsOnFile, [ids.beta]), [ids.beta])
  await sleep(300) // placeWindow has set the snapped bounds
  const betaPin = await boundsOf('beta')
  await moveBy('beta', 37, 23)
  check('beta moved off its pin', JSON.stringify(await boundsOf('beta')) !== JSON.stringify(betaPin), true)
  await windowMenu('Snap Back', 'beta')
  check('Snap Back puts beta back on its pin', await until(() => boundsOf('beta'), betaPin, 5000), betaPin)
  await windowMenu('Pin Window Here', 'alpha')
  check('alpha pinned as well', await until(pinsOnFile, [ids.alpha, ids.beta].sort()), [ids.alpha, ids.beta].sort())
  await windowMenu('Unpin Window', 'alpha')
  check('Unpin Window takes alpha’s pin away', await until(pinsOnFile, [ids.beta]), [ids.beta])
  // Moved before the quit: the relaunch must still open beta at its pin.
  await moveBy('beta', 41, 29)

  // ---- The sidebar hides ----------------------------------------------------------------------------------------

  const betaPage = await pageFor(ids.beta)
  // [sidebars shown, rails]. A hidden sidebar stays in the page (its filter and collapsed sections are kept), not displayed.
  const sidebarOf = (page) => page.evaluate(() => [[...document.querySelectorAll('.sidebar')].filter((e) => e.getClientRects().length > 0).length, document.querySelectorAll('.sidebar-rail').length])
  check('a project window shows its sidebar', await until(() => sidebarOf(betaPage), [1, 0]), [1, 0])
  await betaPage.locator('.sidebar-filter').fill('smoke-filter')
  await betaPage.locator('.sidebar-hide').click()
  check('its hide button leaves the rail in its place', await until(() => sidebarOf(betaPage), [0, 1]), [0, 1])
  check('the hidden sidebar keeps its filter', await betaPage.locator('.sidebar-filter').inputValue(), 'smoke-filter')
  await betaPage.locator('.sidebar-filter').evaluate((input) => input.blur())
  check('alpha’s sidebar is its own', await sidebarOf(alphaPage), [1, 0])
  check('the View menu has Toggle Sidebar', await app.evaluate(({ Menu }) => !!Menu.getApplicationMenu().items.find((i) => i.label === 'View')?.submenu.items.find((i) => i.label === 'Toggle Sidebar')), true)
  // The menu item sends to the focused window, which a test-run app may not have: its channel is
  // sent to alpha's window directly, twice (hide, show).
  const sendToggle = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'alpha').webContents.send('menu:toggle-sidebar'))
  await sendToggle()
  check('the menu’s channel hides the sidebar', await until(() => sidebarOf(alphaPage), [0, 1]), [0, 1])
  await sendToggle()
  check('and shows it again', await until(() => sidebarOf(alphaPage), [1, 0]), [1, 0])
  // File → Toggle Global Panel (plugins A2b; "Toggle Global Claude" before), on its renamed channel,
  // sent to alpha's window directly as above: it opens and closes the Global panel.
  check('the menus have Toggle Global Panel (File), and no Toggle Global Claude', await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.flatMap((m) => (m.submenu?.items ?? []).filter((i) => (i.label ?? '').startsWith('Toggle Global')).map((i) => `${m.label}: ${i.label}`))), ['File: Toggle Global Panel'])
  const globalOf = (page) => page.evaluate(() => [window.__store.getState().globalPanelOpen, [...document.querySelectorAll('.global-sessions .global-panel')].some((e) => e.getClientRects().length > 0)])
  const sendGlobal = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'alpha').webContents.send('menu:toggle-global-panel'))
  const alphaBefore = await sessionsIn(alphaPage)
  check('alpha’s Global panel starts closed', await globalOf(alphaPage), [false, false])
  await sendGlobal()
  check('the menu’s toggle-global-panel channel opens the Global panel', await until(() => globalOf(alphaPage), [true, true]), [true, true])
  // An empty Global panel starts no session: it shows just its +.
  await sleep(1500)
  check('the empty Global panel starts no session, and shows its +', [await sessionsIn(alphaPage), await alphaPage.locator('.global-tab-add').count()], [alphaBefore, 1])
  await sendGlobal()
  check('and closes it again', await until(() => globalOf(alphaPage), [false, false]), [false, false])

  // ---- Quit, relaunch: the windows come back -------------------------------------------------------------

  // A size that fits this display's work area (a CI Mac's virtual screen is small, and a restore
  // clamps the window to the work area), so the check below sees what was set.
  // The size is between 900x600 and 1000x700 (well over the 480x320 minimum), placed at the work
  // area's corner, and what the window actually took is what the restore must give back.
  const alphaSize = await app.evaluate(({ BrowserWindow, screen }) => {
    const area = screen.getPrimaryDisplay().workArea
    const win = BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'alpha')
    win.setBounds({ x: area.x, y: area.y, width: Math.max(900, Math.min(1000, area.width - 40)), height: Math.max(600, Math.min(700, area.height - 40)) })
    const { width, height } = win.getBounds()
    return { set: [width, height], area: [area.width, area.height] }
  })
  // The new bounds are recorded on a debounce; quitting records them anyway.
  await sleep(800)
  await collectDialogs()
  await closeApp(app)
  // A server window whose server is unknown (no such entry): main restores it on its target, keeps
  // that target whatever the renderer shows ("Server removed"), and records it again at quit.
  const openWindowsPath = join(userData, 'open-windows.json')
  const recordedSidebars = Object.fromEntries(JSON.parse(readFileSync(openWindowsPath, 'utf8')).map((e) => [e.projectId, e.sidebarHidden ?? false]))
  check('quit records beta’s hidden sidebar, and not alpha’s', [recordedSidebars[ids.beta], recordedSidebars[ids.alpha]], [true, false])
  const missing = { kind: 'server', serverEntryId: 'smoke-missing-server', projectId: 'smoke-missing-project' }
  writeFileSync(openWindowsPath, JSON.stringify([...JSON.parse(readFileSync(openWindowsPath, 'utf8')), missing], null, 2))
  app = await launch()
  await app.firstWindow()
  const ra = await pageFor(ids.alpha)
  const rb = await pageFor(ids.beta)
  check('the three windows are back, alpha and beta on their projects', [await until(windowCount, 3), await targetOf(ra), await targetOf(rb)], [3, ids.alpha, ids.beta])
  // Asked again, main hands a server window its target (state.target): main's view, not the renderer's.
  const mainTarget = (page) => page.evaluate(() => window.api.takeInitialWindowState().then((s) => s.server)).catch(() => undefined)
  const missingTarget = { serverEntryId: missing.serverEntryId, projectId: missing.projectId }
  let rm = null
  for (let i = 0; i < 60 && !rm; i++) {
    for (const page of app.windows()) if (!rm && !page.isClosed() && JSON.stringify(await mainTarget(page)) === JSON.stringify(missingTarget)) rm = page
    if (!rm) await sleep(250)
  }
  check('the unknown server’s window is restored on its target', !!rm, true)
  if (!rm) throw new Error('no window on the unknown server’s target')
  const titles = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).sort())
  check('it shows Server removed', [await until(() => rm.locator('text=Server removed').count().then((n) => n > 0), true), await until(titles, ['Server removed', 'alpha', 'beta'].sort())], [true, ['Server removed', 'alpha', 'beta'].sort()])
  await rm.reload()
  await rm.waitForLoadState('domcontentloaded')
  check('and keeps its target across a reload', await until(() => mainTarget(rm), missingTarget), missingTarget)
  const bounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'alpha')?.getBounds() ?? null)
  check(`alpha keeps its size (set ${alphaSize.set.join('x')} in a ${alphaSize.area.join('x')} work area)`, bounds && [bounds.width, bounds.height], alphaSize.set)
  check('beta comes back at its pin, not where it was at quit', await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'beta')?.getBounds() ?? null), betaPin), betaPin)
  check("and lists its session again (it ran on the server meanwhile)", await until(() => sessionsIn(ra), [sa]), [sa])
  await ra.reload()
  await ra.waitForLoadState('domcontentloaded')
  check('the target survives a reload', await until(() => targetOf(ra), ids.alpha), ids.alpha)
  // Restored with no Global tabs: its Global panel opens empty, with just the +, and starts none.
  await until(() => sessionsIn(ra), [sa])
  await ra.evaluate(() => window.__store.getState().setGlobalPanelOpen(true))
  check('the restored window’s Global panel opens with no tabs', await until(() => globalOf(ra), [true, true]), [true, true])
  await sleep(1500)
  check('…just its +, and no session started', [await ra.locator('.global-tab').count(), await ra.locator('.global-tab-add').count(), await sessionsIn(ra)], [0, 1, [sa]])
  await ra.evaluate(() => window.__store.getState().setGlobalPanelOpen(false))
  check('beta comes back with its sidebar hidden, alpha with it shown', [await until(() => sidebarOf(rb), [0, 1]), await until(() => sidebarOf(ra), [1, 0])], [[0, 1], [1, 0]])
  await rb.reload()
  await rb.waitForLoadState('domcontentloaded')
  check('and it stays hidden across a reload', await until(() => sidebarOf(rb), [0, 1]), [0, 1])
  await rb.locator('.sidebar-show').click()
  check('the rail’s button brings it back', await until(() => sidebarOf(rb), [1, 0]), [1, 0])

  // ---- The navigation guard -----------------------------------------------------------------------------

  await app.evaluate(({ shell }) => {
    globalThis.__opened = []
    shell.openExternal = async (url) => void globalThis.__opened.push(url)
  })
  const foreign = createServer((_req, res) => res.end('<p>foreign</p>'))
  await new Promise((done) => foreign.listen(0, '127.0.0.1', done))
  const foreignUrl = `http://127.0.0.1:${foreign.address().port}/trek-nav-guard`
  const appUrl = rb.url()
  // Each step's positive control is main handing the link on (openUrl): by then it has blocked it.
  // The file: link goes before the https one, so once the https one is handed on, main has
  // handled (and dropped) the file: one: window.open reaches main in order.
  const opened = () => app.evaluate(() => [...globalThis.__opened].sort())
  await rb.evaluate((u) => (location.href = u), foreignUrl).catch(() => {})
  // openUrl first asks Chrome (osascript, up to 3 s each) for a matching tab.
  check('a foreign page is blocked, and handed to the browser', [await until(opened, [foreignUrl], 20_000), rb.url()], [[foreignUrl], appUrl])
  check('the api is still there', await rb.evaluate(() => typeof window.api), 'object')
  await rb.evaluate(() => window.open('file:///etc/hosts'))
  await rb.evaluate(() => window.open('https://example.invalid/trek-open-guard'))
  check('http(s) links open externally, other schemes are dropped', await until(opened, [foreignUrl, 'https://example.invalid/trek-open-guard'].sort(), 20_000), [foreignUrl, 'https://example.invalid/trek-open-guard'].sort())
  foreign.close()
  check('window.open adds no window', [await windowCount(), rb.url()], [3, appUrl])

  // ---- Recorded at quit -----------------------------------------------------------------------------------

  await collectDialogs()
  await closeApp(app)
  app = null
  const saved = JSON.parse(readFileSync(openWindowsPath, 'utf8'))
  const want = [['server', 'local', ids.alpha], ['server', 'local', ids.beta], ['server', missing.serverEntryId, missing.projectId]].sort()
  check('quit records the three windows by server target, the unknown server’s too', saved.map((e) => [e.kind, e.serverEntryId, e.projectId]).sort(), want)

  // ---- Several windows of one project ---------------------------------------------------------------------

  app = await launch()
  await app.firstWindow()
  await pageFor(ids.alpha)
  await until(windowCount, 3)
  await windowMenu('Duplicate Window', 'alpha')
  check('Duplicate Window opens a second window on alpha', await until(windowCount, 4), 4)
  check('titled alpha — 2', await until(titles, ['Server removed', 'alpha', 'alpha — 2', 'beta'].sort()), ['Server removed', 'alpha', 'alpha — 2', 'beta'].sort())
  const alphaPages = async () => {
    const out = []
    for (const page of app.windows()) if (!page.isClosed() && (await targetOf(page)) === ids.alpha) out.push(page)
    return out
  }
  check('both windows show alpha', await until(async () => (await alphaPages()).length, 2), 2)
  for (const page of await alphaPages()) check('each lists alpha’s session', await until(() => sessionsIn(page), [sa]), [sa])
  const rbAgain = await pageFor(ids.beta)
  check('opening alpha again adds no window', [await openIn(rbAgain, ids.alpha, 'alpha'), await windowCount()], [false, 4])
  // The Server removed window still holds its target in main, so the empty window is a New Window.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find((i) => i.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
  check('New Window adds an empty one', await until(windowCount, 5), 5)
  await until(titles, ['Server removed', 'Trek Dev', 'alpha', 'alpha — 2', 'beta'].sort())
  await windowMenu('Duplicate Window', 'Trek Dev')
  await sleep(800)
  check('Duplicate Window on a window with no project adds none', await windowCount(), 5)
  await closeByTitle('Trek Dev')
  check('the empty window closes', await until(windowCount, 4), 4)

  const pinSlots = () =>
    existsSync(layoutsPath)
      ? JSON.parse(readFileSync(layoutsPath, 'utf8')).setups.flatMap((s) => s.pins.filter((p) => p.target.projectId === ids.alpha).map((p) => p.slot ?? 0)).sort()
      : []
  const alphaBeforePin = await boundsOf('alpha')
  await windowMenu('Pin Window Here', 'alpha — 2')
  check('the second window pins its own slot', await until(pinSlots, [1]), [1])
  await sleep(300)
  const secondPin = await boundsOf('alpha — 2')
  check('alpha’s first window did not move', await boundsOf('alpha'), alphaBeforePin)
  await moveBy('alpha — 2', 37, 23)
  await windowMenu('Snap Back', 'alpha — 2')
  check('Snap Back returns the second window to its pin', await until(() => boundsOf('alpha — 2'), secondPin, 5000), secondPin)
  await moveBy('alpha — 2', 41, 29)

  await sleep(800)
  await collectDialogs()
  await closeApp(app)
  const alphaSlots = JSON.parse(readFileSync(openWindowsPath, 'utf8')).filter((e) => e.projectId === ids.alpha).map((e) => e.slot ?? 0).sort()
  check('quit records alpha at slots 0 and 1', alphaSlots, [0, 1])

  app = await launch()
  await app.firstWindow()
  check('after a relaunch both alpha windows are back', await until(titles, ['Server removed', 'alpha', 'alpha — 2', 'beta'].sort()), ['Server removed', 'alpha', 'alpha — 2', 'beta'].sort())
  check('the second at its pin', await until(() => boundsOf('alpha — 2'), secondPin), secondPin)
  await collectDialogs()
  await closeApp(app)
  app = null
  check('no error dialogs', errorBoxes, [])
  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
  if (existsSync(logPath)) console.error(`server.log:\n${readFileSync(logPath, 'utf8').slice(-4000)}`)
} finally {
  clearTimeout(watchdog)
  await finish()
}
