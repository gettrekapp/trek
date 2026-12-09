// scripts/workers-ui-smoke.mjs — worker servers from the desktop app (plan 1b), in a window.
//
// Run: npm run smoke:workers-ui   (builds the app and the server, then runs this script)
//
// Two plain `trek-server start`s on loopback (A, home; B, the worker), each with its own HOME,
// config dir (so its own secrets.json), token and data dir, its own clone of one bare origin in the
// temp dir, a fake agent as Claude, and the not-signed-in stub gh every smoke gets (smokeGh.mjs).
// A has a project on its clone. The built app runs with a temp HOME and --user-data-dir, no Local
// server, main's message boxes stubbed (each answered with button 1: a confirm's OK), both servers
// saved; A's project window does the rest. It checks:
//   - both welcomes list worker; A's window opens; Settings shows a Servers tab;
//   - Servers → Add worker server… lists B (not A); Attach: the row says Connected with a load
//     label; A's secrets file has worker:<id>;
//   - no window's store or page holds A's token, B's token or the minted worker token;
//   - server labels (L; TREK_SERVER_TEST_LABELS fixes each server's detected labels): Servers shows
//     home's detected chips; + Tag gpu on the worker adds a custom chip, Remove gpu takes it away;
//     Needs labels xcode in Add Worktree greys home out of the Server picker;
//   - New worktree (home runs an agent): the Server picker lists Auto, Server A, Server B with load
//     labels; Auto creates the worktree on B: its row has the badge, its folder is beside B's clone;
//   - neither the sidebar row's badge nor the detail header's is clipped by its long branch name;
//   - the worker row's menu has no Reveal, Open in VS Code or Move, but Promote to primary (2c-2b) and Run workflow
//     (a home row's has Move, Promote and Run workflow too); no History tab; its right-click menu has only Run workflow, which runs on B;
//   - 2c-2b: B's main checkout has its own row, tagged (and hover-carded) "main checkout · Server B"; clicking it
//     shows B's clone, not home's primary tab; a selection of no row falls back to home's main; a fake docker on each
//     server's PATH and a fake docker/stack/stack.sh: the worker row's Stack panel starts the stack on B (links say
//     "opens on Server B") and stops it; while B is offline the Stack button stays, disabled;
//   - its first session shows the fake agent's banner; typing comes back;
//   - the link to B cut (B is saved at a loopback proxy's address, which drops it): the row is
//     greyed with a quiet (idle) dot, the pane says Worker server Server B is offline, no Process exited or Restart, New
//     session disabled, Servers says Offline; the link back: the overlay goes and the terminal
//     attaches to the same pty again (banner in the replay, typing comes back);
//   - B stopped (its pid): the same offline checks; started again on the same port: the row is
//     back, unloaded with its session saved, and Load session starts it again on B;
//   - the Changes tab on the worker row lists a file written in its folder;
//   - Delete worktree (its window confirm offers B's stack as a box) removes the row and the folder;
//   - Detach (confirmed) leaves "No worker servers yet.";
//   - no error dialogs, console or page errors.
//
// Prints WORKERS UI SMOKE PASS (n checks) or WORKERS UI SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect as connectTcp, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { realPath } from '../src/host/pathContainment.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { homeEnv } from './smokeShell.mjs'
import { writeFakeAgent, isFakeAgentCommand } from './fakeAgent.mjs'
import { openSettingsTab } from './smokeSettings.mjs'

const WATCHDOG_MS = 240_000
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
/** Polls `fn` until its value equals `expected` (JSON) or `ms` passes; returns the last value. */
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-workers-ui-smoke-')))
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
for (const dir of [appHome, userData]) mkdirSync(dir, { recursive: true })
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (...args) => execFileSync('git', ['-c', 'user.name=c', '-c', 'user.email=c@c', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8', env: gitEnv })

const BANNER = 'FAKE_AGENT_BANNER'
const agentPids = join(work, 'agent-pids')
// Prints its banner, echoes what it reads as ECHO:<text>, lingers.
const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(agentPids)}, process.pid + '\\n')`,
    `console.log(${JSON.stringify(BANNER)})`,
    "process.stdin.on('data', (d) => process.stdout.write('ECHO:' + String(d).trim() + '\\n'))",
    'setTimeout(() => {}, 300_000)'
  ].join('\n')
)

const origin = join(work, 'origin.git')
git('init', '-q', '--bare', origin)

/** One server's files: its HOME (with its clone), config dir (its secrets.json beside the config), token and data dir. */
function serverFiles(name) {
  const home = join(work, `${name}-home`)
  const data = join(work, `${name}-data`)
  const configDir = join(work, `${name}-config`)
  for (const dir of [home, data, configDir]) mkdirSync(dir, { recursive: true })
  const repo = join(home, 'repos', 'app')
  const token = randomBytes(16).toString('base64url')
  return { name, label: `Server ${name.toUpperCase()}`, home, data, repo, token, configDir, configPath: join(configDir, 'config.json'), port: 0, proc: null, labels: '', env: {} }
}
const A = serverFiles('a')
const B = serverFiles('b')
// Server labels (L): fixed detected labels per server (TREK_SERVER_TEST_LABELS), not this machine's probes.
A.labels = 'linux,x64'
B.labels = 'macos,macos:26.1,xcode,xcode:27.2'
// 2c-2b: a fake docker per server (first on its PATH): `ps -q --filter label=…=trek-<slug>` lists one container while
// <its docker state>/trek-<slug> exists. stack.sh (committed below) writes that file and the registry entry on `up`.
// Nothing runs a real docker
for (const s of [A, B]) {
  s.bin = join(work, `${s.name}-bin`)
  s.dockerState = join(work, `${s.name}-docker`)
  s.registry = join(work, `${s.name}-stacks`)
  for (const d of [s.bin, s.dockerState, s.registry]) mkdirSync(d, { recursive: true })
  writeFileSync(join(s.bin, 'docker'), `#!/bin/sh
if [ "$1" = ps ]; then
  for a in "$@"; do case "$a" in label=*) name="\${a##*=}" ;; esac; done
  [ -n "$name" ] && [ -f '${s.dockerState}'/"$name" ] && echo c1
fi
exit 0
`, { mode: 0o755 })
  s.env = { ...s.env, PATH: `${s.bin}:${process.env.PATH}`, TREK_STACK_REGISTRY: s.registry, TREK_SMOKE_DOCKER_STATE: s.dockerState }
}
git('init', '-q', '-b', 'main', A.repo)
writeFileSync(join(A.repo, 'README'), 'one\n')
// 2c-2b: stack.sh on main, so both clones and every worktree have it. The stack service runs it with bash, the worktree
// as its cwd and the server's env: up registers the worktree on port 4100 and "starts" a container (the fake docker's
// state file); down and destroy remove it
mkdirSync(join(A.repo, 'docker', 'stack'), { recursive: true })
writeFileSync(join(A.repo, 'docker', 'stack', 'stack.sh'), `#!/bin/sh
# pwd -P: the stack service compares the registry's path with the worktree's physical path (/private/var on macOS)
ws="$(pwd -P)"
name="trek-$(basename "$ws")"
case "$1" in
  up) printf 'path=%s\\nport=4100\\n' "$ws" > "$TREK_STACK_REGISTRY/$name"; touch "$TREK_SMOKE_DOCKER_STATE/$name"; echo up ;;
  down|destroy) rm -f "$TREK_SMOKE_DOCKER_STATE/$name"; echo down ;;
esac
exit 0
`, { mode: 0o755 })
git('-C', A.repo, 'add', '.')
git('-C', A.repo, 'commit', '-q', '-m', 'init')
git('-C', A.repo, 'remote', 'add', 'origin', origin)
git('-C', A.repo, 'push', '-q', 'origin', 'main')
git('clone', '-q', origin, B.repo)
for (const s of [A, B]) {
  const tokenHash = createHash('sha256').update(s.token, 'utf8').digest('hex')
  writeFileSync(s.configPath, JSON.stringify({ name: s.label, tokenHash, repos: [{ id: 'app', name: 'app', path: s.repo }], llm: { providers: { claude: { command: fakeAgent } } } }))
}
// Long enough that the detail header's title overflows: the server badge after it must still show.
const BRANCH = `feat-worker-${'long-branch-name-'.repeat(6)}end`
const workerPath = `${B.repo}-${BRANCH}`

// Every message box answered with button 1 (a confirm's OK: [Cancel, OK]), and recorded.
const mainStub = join(work, 'main-stub.cjs')
writeFileSync(
  mainStub,
  `const { dialog } = require('electron')
globalThis.__dialogs = []
dialog.showMessageBox = async (...args) => {
  const o = args.find((a) => a && typeof a === 'object' && 'message' in a) ?? {}
  globalThis.__dialogs.push({ type: o.type ?? null, message: o.message })
  return { response: 1, checkboxChecked: false }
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

let app = null
const sdks = []
const pageErrors = []
const watch = (page) => {
  page.on('pageerror', (e) => pageErrors.push(`PAGEERROR: ${String(e)}`))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
}

const stopDaemon = async (s) => {
  const d = s.proc
  if (!d || d.exitCode !== null || d.signalCode !== null) return
  const exited = new Promise((r) => d.once('exit', r))
  d.kill()
  await Promise.race([exited, sleep(5000).then(() => d.kill('SIGKILL'))])
}

let exitCode = 1
let finished = false
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  for (const sdk of sdks) sdk.close()
  await closeApp(app)
  proxy?.close()
  for (const s of [A, B]) await stopDaemon(s)
  const pids = existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').map(Number) : []
  for (const pid of pids) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  for (const s of [A, B]) spawnSync('git', ['-C', s.repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  const passed = exitCode === 0 && failedChecks.length === 0
  console.log(passed ? `WORKERS UI SMOKE PASS (${checks.length} checks)` : `WORKERS UI SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
  process.exit(passed ? 0 : 1)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(`interrupted (${signal})`))
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

/** Starts (or restarts, on the same port) one server's daemon; resolves its ws URL. */
async function startDaemon(s) {
  if (!s.port) s.port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', s.configPath, '--port', String(s.port), '--data-dir', s.data], {
      cwd: join(root, 'server'),
      env: { ...gitEnv, ...homeEnv(s.home), XDG_STATE_HOME: join(s.home, '.local', 'state'), SHELL: '/bin/sh', TREK_SERVER_TEST_LABELS: s.labels, ...s.env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    s.proc = d
    let output = ''
    const timer = setTimeout(() => reject(new Error(`trek-server ${s.name} did not start:\n${output}`)), DAEMON_READY_MS)
    d.stdout.on('data', (b) => {
      output += b
      if (/listening on ws:\/\//.test(output)) {
        clearTimeout(timer)
        resolve()
      }
    })
    d.stderr.on('data', (b) => {
      output += b
      process.stderr.write(`[${s.name}] ${b}`)
    })
    d.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`trek-server ${s.name} exited (${code}):\n${output}`))
    })
  })
  return `ws://127.0.0.1:${s.port}`
}

/** A TCP proxy on a free loopback port to `port`: cut() drops every connection and stops listening; restore() listens again on the same port. */
async function startProxy(port) {
  const sockets = new Set()
  const listenPort = await freePort()
  let server = null
  const listen = () =>
    new Promise((resolve, reject) => {
      server = createServer((client) => {
        const upstream = connectTcp(port, '127.0.0.1')
        sockets.add(client)
        sockets.add(upstream)
        const drop = () => {
          client.destroy()
          upstream.destroy()
          sockets.delete(client)
          sockets.delete(upstream)
        }
        client.on('error', drop).on('close', drop)
        upstream.on('error', drop).on('close', drop)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      server.once('error', reject)
      server.listen(listenPort, '127.0.0.1', resolve)
    })
  await listen()
  return {
    url: `ws://127.0.0.1:${listenPort}`,
    cut: async () => {
      const closed = new Promise((r) => server.close(r))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await closed
    },
    restore: listen,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server?.close()
    }
  }
}
let proxy = null

async function connect(s) {
  const sdk = new ServerConnection({ url: `ws://127.0.0.1:${s.port}`, token: s.token, createSocket: globalSocketFactory, client: 'workers-ui-smoke' })
  sdks.push(sdk)
  sdk.connect()
  await until(() => sdk.status, 'connected', 5000)
  await until(() => sdk.welcome !== null, true, 5000)
  return sdk
}

const agentCount = () => (existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').filter(Boolean).length : 0)
const secretsOf = (s) => {
  const file = join(s.configDir, 'secrets.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}

try {
  // ---- 1. Two servers; a project on A; A's window with Settings → Servers ------------------------

  const aUrl = await startDaemon(A)
  await startDaemon(B)
  const a = await connect(A)
  const b = await connect(B)
  proxy = await startProxy(B.port)
  check('both welcomes list worker', [a.welcome.capabilities.includes('worker'), b.welcome.capabilities.includes('worker')], [true, true])
  const { projectId } = await a.request('project.create', { name: 'Split', repositories: [{ path: A.repo }] })
  const project = async () => {
    const topic = `project:${projectId}`
    const { snapshot } = await a.request('sub.subscribe', { topic })
    await a.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  // A home worktree, to compare the worker row's menu with.
  await a.request('worktree.create', { projectId, repoId, branch: 'feat-home', createBranch: true })

  const env = { ...process.env, ...homeEnv(appHome), XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entryA = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Server A', url: u, token: t }), [aUrl, A.token])
  // B is saved (and so given to A) at a loopback proxy's address: the smoke can cut the link while B runs.
  const entryB = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Server B', url: u, token: t }), [proxy.url, B.token])
  const linkStatus = (id) => win.evaluate((x) => window.api.appServers.links().then((l) => l.servers.find((s) => s.id === x)?.status ?? null), id)
  check("main's connections to both servers are up", [await until(() => linkStatus(entryA.id), 'connected'), await until(() => linkStatus(entryB.id), 'connected')], ['connected', 'connected'])
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'Split', 'Server A')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entryA.id, projectId])
  const sidebar = win.locator('.server-window .sidebar')
  const detail = win.locator('.server-window .detail')
  const rows = win.locator('.server-window .wt-row')
  check("A's project window lists its two worktrees", await until(() => rows.count(), 2), 2)
  check("the window's worker feature is on", await until(() => win.evaluate(() => window.__features().worker), true), true)

  const settingsButton = win.locator('.server-window .sidebar button[title="App settings"]')
  const settings = win.locator('.server-window .settings-panel')
  const openServers = async () => {
    if (!(await settings.isVisible())) await settingsButton.click()
    await settings.waitFor({ timeout: 5000 })
    await openSettingsTab(settings, 'Servers')
  }
  await settingsButton.click()
  await settings.waitFor({ timeout: 5000 })
  check('Settings shows a Servers tab', await settings.getByRole('tab', { name: 'Servers', exact: true }).count(), 1)
  await openServers()
  check('Servers lists no worker yet', await settings.getByText('No worker servers yet.').count(), 1)

  // ---- 2. Attach B --------------------------------------------------------------------------

  await settings.locator('button', { hasText: 'Add worker server…' }).click()
  const addModal = win.locator('.add-worker-modal')
  await addModal.waitFor({ timeout: 5000 })
  const candidates = addModal.locator('.worker-candidate')
  await candidates.first().waitFor({ timeout: 10_000 })
  check('Add worker server lists B, and not A', await until(async () => (await candidates.allTextContents()).map((t) => t.split('ws://')[0]), ['Server B']), ['Server B'])
  await until(() => candidates.first().locator('input').isDisabled(), false)
  await candidates.first().locator('input').check()
  await addModal.locator('button', { hasText: /^Attach$/ }).click()
  await addModal.waitFor({ state: 'detached', timeout: 15_000 })
  const workerRow = settings.locator('.worker-row', { hasText: 'Server B' })
  check('within 15 s the row says Connected with a load label', await until(async () => /Connected · \d+ agents? · load \d+\.\d/.test((await workerRow.textContent().catch(() => '')) ?? ''), true, 15_000), true)
  const workerId = (await project()).workers?.[0]?.id
  const minted = secretsOf(A)[`worker:${workerId}`]
  check("A's secrets file has worker:<id>", [typeof workerId, typeof minted, (minted ?? '').length > 0], ['string', 'string', true])
  check("B's secrets file has no copy of it", Object.values(secretsOf(B)).includes(minted), false)

  // ---- 2b. Server labels (L) in Servers -------------------------------------------------------
  const homeRow = settings.locator('.worker-row', { hasText: '(home)' })
  check('the home row shows a detected chip linux', await until(() => homeRow.locator('.server-label-chip.detected', { hasText: /^linux$/ }).count(), 1, 10_000), 1)
  const workerCustom = workerRow.locator('.server-label-chip.custom', { hasText: /^gpu/ })
  await until(() => workerRow.locator('.server-label-chip.detected', { hasText: /^xcode:27\.2$/ }).count(), 1, 10_000)
  await workerRow.locator('button', { hasText: '+ Tag' }).click()
  const tagInput = workerRow.getByLabel('New tag', { exact: true })
  await tagInput.fill('gpu')
  await tagInput.press('Enter')
  check('+ Tag gpu on the worker row: a custom chip gpu appears', await until(() => workerCustom.count(), 1, 10_000), 1)
  await workerRow.getByRole('button', { name: 'Remove gpu', exact: true }).click()
  check('Remove gpu: the chip goes', await until(() => workerCustom.count(), 0, 10_000), 0)

  // ---- 3. No token in a window ---------------------------------------------------------------

  const held = await Promise.all(app.windows().map((w) => w.evaluate(() => [JSON.stringify(window.__store.getState()), document.documentElement.outerHTML].join('\n'))))
  check("no window's store or page holds A's token, B's token or the minted worker token", held.some((h) => h.includes(A.token) || h.includes(B.token) || (minted && h.includes(minted))), false)

  // ---- 4. New worktree: the Server picker; Auto goes to B ----------------------------------------

  const home = await project()
  const homeMain = home.repositories[0].worktrees.find((w) => w.isMain)
  await a.request('session.start', { projectId, worktreeId: homeMain.id, cols: 80, rows: 24, title: 'home agent' })
  check("home's agent is running", await until(() => agentCount(), 1, 10_000), 1)

  // Close Settings (a worktree click), then the repository's New worktree.
  await rows.first().click()
  await until(() => settings.isVisible(), false)
  await sidebar.locator('.repo-action[title^="New worktree"]').first().click()
  const wtModal = win.locator('.modal', { hasText: 'Add Worktree' })
  await wtModal.waitFor({ timeout: 5000 })
  const picker = wtModal.getByLabel('Server', { exact: true })
  await picker.waitFor({ timeout: 10_000 })
  const options = await picker.locator('option').allTextContents()
  check('the Server picker lists Auto, Server A, Server B', options.map((o) => o.split(' — ')[0]), ['Auto', 'Server A', 'Server B'])
  check('home and B have load labels', [/^Server A — \d+ agents? · load \d+\.\d$/.test(options[1] ?? ''), /^Server B — \d+ agents? · load \d+\.\d$/.test(options[2] ?? '')], [true, true])
  check('Auto is the default', await picker.inputValue(), 'auto')
  // Server labels (L): Needs labels xcode greys home out (B has xcode); then the requirement goes again.
  const needs = wtModal.getByLabel('Needs labels', { exact: true })
  await needs.fill('xcode')
  await needs.press('Enter')
  const optionDisabled = (i) => picker.locator('option').nth(i).evaluate((el) => el.disabled)
  check('Needs labels xcode: the Server picker greys home out, not B', await until(async () => [await optionDisabled(1), await optionDisabled(2)], [true, false], 5000), [true, false])
  await wtModal.getByRole('button', { name: 'Remove xcode', exact: true }).click()
  await until(() => optionDisabled(1), false, 5000)
  await wtModal.locator('input[placeholder="branch name"]').fill(BRANCH)
  await wtModal.locator('button', { hasText: 'Create' }).click()
  await wtModal.waitFor({ state: 'detached', timeout: 30_000 })
  const rowOf = async () => (await project()).repositories[0].worktrees.find((w) => w.branch === BRANCH)
  const created = await until(async () => (await rowOf())?.server?.id ?? null, workerId, 10_000)
  check('Auto created the worktree on B', created, workerId)
  check("its folder is beside B's clone, not A's", [existsSync(workerPath), existsSync(`${A.repo}-${BRANCH}`)], [true, false])
  const wRow = rows.filter({ hasText: BRANCH.slice(0, 20) })
  await wRow.waitFor({ timeout: 10_000 })
  check('its sidebar row has the badge "⛰ Server B"', (await wRow.locator('.wt-server').textContent())?.trim(), '⛰ Server B')
  const sideBadge = await wRow.locator('.wt-server').evaluate((el) => ({ width: el.getBoundingClientRect().width, full: el.scrollWidth }))
  check("a long branch name doesn't collapse the sidebar row's badge", sideBadge.full <= Math.ceil(sideBadge.width) + 1 && sideBadge.width > 40, true)

  // ---- 4b. The detail header's badge, after a long branch name -----------------------------------

  await wRow.click()
  await detail.locator('.detail-path', { hasText: BRANCH }).waitFor({ timeout: 10_000 })
  const headerBadge = detail.locator('.detail-title .wt-server')
  check('the detail header has the badge', (await headerBadge.textContent())?.trim(), '⛰ Server B')
  const badgeBox = await headerBadge.evaluate((el) => {
    const title = el.closest('.detail-title').getBoundingClientRect()
    const r = el.getBoundingClientRect()
    return { inside: r.left >= title.left - 0.5 && r.right <= title.right + 0.5, whole: el.scrollWidth <= Math.ceil(r.width) + 1, width: Math.round(r.width) }
  })
  check("a long branch name doesn't clip the header's badge", [badgeBox.inside, badgeBox.whole, badgeBox.width > 40], [true, true, true])

  // ---- 5. No machine-local or refused actions on the worker row --------------------------------

  /** The detail's Worktree actions menu: each item's text, or with `states` each item's [text, disabled]. */
  const menuItems = async (states = false) => {
    await detail.locator('.btn-icon[title="Worktree actions"]').click()
    await detail.locator('.detail-menu-item').first().waitFor({ timeout: 5000 })
    const items = states
      ? await detail.locator('.detail-menu-item').evaluateAll((els) => els.map((el) => [el.textContent ?? '', el.classList.contains('disabled')]))
      : await detail.locator('.detail-menu-item').allTextContents()
    await win.keyboard.press('Escape')
    const backdrop = win.locator('.detail-menu-backdrop')
    if (await backdrop.count()) await backdrop.first().click()
    return items
  }
  const refused = /Reveal|VS Code|Move to another server/
  const workerItems = await menuItems()
  check("the worker row's menu has no Reveal, Open in VS Code or Move", workerItems.filter((t) => refused.test(t)), [])
  // 2c-2b: Promote is offered on a worker row now, and enabled (B is online and can)
  check("2c-2b: the worker row's menu offers Promote to primary…, enabled", (await menuItems(true)).filter(([t]) => /Promote to primary/.test(t)), [['Promote to primary…', false]])
  check("the worker row's menu has Run workflow ▸ (2c-1)", workerItems.filter((t) => /Run workflow/.test(t)).length, 1)
  check('and no History tab', await detail.locator('.panel-btn', { hasText: /^History$/ }).count(), 0)
  // 2c-1: the row's right-click menu offers Run workflow ▸ only (no plugin entries), and runs one on the worker
  const wfId = (await a.request('workflow.save', { projectId, workflow: { name: 'Note it', enabled: true, inputs: [], settings: { concurrency: 'parallel' }, nodes: [
    { id: 't', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} },
    { id: 'note', kind: 'action.setNote', position: { x: 280, y: 0 }, config: { mode: 'replace', note: 'from the worker row' } },
    { id: 'end', kind: 'logic.end', position: { x: 560, y: 0 }, config: {} }
  ], edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'note' } }, { id: 'e2', from: { node: 'note', port: 'next' }, to: { node: 'end' } }] } })).id
  await wRow.click({ button: 'right' })
  const ctxMenu = win.locator('.wt-context-menu')
  check("the worker row's right-click menu opens", await until(() => ctxMenu.count(), 1, 5000), 1)
  check("it holds Run workflow ▸ only", (await ctxMenu.locator('[role=menuitem]').allTextContents()).map((t) => t.trim()), ['Run workflow ▸'])
  await ctxMenu.getByRole('menuitem', { name: /Run workflow/ }).click()
  await ctxMenu.getByRole('menuitem', { name: 'Note it' }).click()
  check('the run from the worker row succeeds', await until(async () => (await a.request('workflowRun.list', { projectId, workflowId: wfId })).runs[0]?.status, 'succeeded', 20_000), 'succeeded')
  check("and set the note on the worker's branch", await until(async () => (await project()).repositories[0].branchData?.[BRANCH]?.note ?? null, 'from the worker row', 10_000), 'from the worker row')
  await until(() => win.locator('.wt-context-menu').count(), 0, 5000)

  // Compared with a home row, which has them.
  const hRow = rows.filter({ hasText: 'feat-home' })
  await hRow.click()
  await detail.locator('.detail-path', { hasText: 'feat-home' }).waitFor({ timeout: 10_000 })
  const homeItems = await menuItems()
  check("a home row's menu has Move, Promote and Run workflow; and a History tab", [
    homeItems.some((t) => t.includes('Move to another server')),
    homeItems.some((t) => t.includes('Promote')),
    homeItems.some((t) => t.includes('Run workflow')),
    await detail.locator('.panel-btn', { hasText: /^History$/ }).count()
  ], [true, true, true, 1])
  await hRow.click({ button: 'right' })
  check("a home row's right-click menu opens", await until(() => win.locator('.wt-context-menu').count(), 1, 5000), 1)
  await win.locator('.detail-menu-backdrop').first().click()
  await until(() => win.locator('.wt-context-menu').count(), 0, 5000)

  // ---- 5b. 2c-2b: the worker's main checkout row, and the Stack panel on a worker row ----------------

  const mainTag = 'main checkout · Server B'
  const workerMainRow = rows.filter({ has: win.locator('.primary-tag', { hasText: mainTag }) })
  check("the worker's main checkout has its own sidebar row, tagged \"main checkout · Server B\"", await until(() => workerMainRow.count(), 1, 10_000), 1)
  check("home's main checkout is still the one tagged primary", await rows.filter({ has: win.locator('.primary-tag', { hasText: /^primary$/ }) }).count(), 1)
  const homeMainRow = rows.filter({ has: win.locator('.primary-tag', { hasText: /^primary$/ }) })
  // Its hover card says the same
  await workerMainRow.hover()
  const card = win.locator('.wt-card')
  check('its hover card says "main checkout · Server B"', await until(async () => ((await card.locator('.wt-card-path').textContent().catch(() => '')) ?? '').endsWith(` · ${mainTag}`), true, 5000), true)
  await sidebar.locator('.repo-action').first().hover()
  await until(() => card.count(), 0, 5000)
  // Clicking it shows B's main checkout (its own instance), not home's primary tab
  await workerMainRow.click()
  check("clicking it shows B's main checkout, not home's", await until(async () => (await detail.locator('.detail-path').textContent())?.trim(), B.repo, 10_000), B.repo)
  check('and selects that row, not home\'s main', [
    await until(() => workerMainRow.evaluate((el) => el.classList.contains('selected')), true, 5000),
    await homeMainRow.evaluate((el) => el.classList.contains('selected'))
  ], [true, false])
  check("its menu offers Promote branch to worktree… (2c-2b)", (await menuItems()).filter((t) => /Promote branch to worktree/.test(t)).length, 1)
  // A selection that names no row exactly falls back to the repository's main checkout: home's, never B's
  await win.evaluate(() => {
    const st = window.__store.getState()
    window.__store.setState({ selected: { worktreeId: 'gone', path: '/gone/nowhere', repoId: st.project.repositories[0].id }, activeWorktreeId: null, projectPage: null })
  })
  check("a selection of no row falls back to home's main checkout, not B's", await until(async () => (await detail.locator('.detail-path').textContent())?.trim(), A.repo, 10_000), A.repo)
  check('and highlights home\'s main row, not B\'s', [
    await until(() => homeMainRow.evaluate((el) => el.classList.contains('selected')), true, 5000),
    await workerMainRow.evaluate((el) => el.classList.contains('selected'))
  ], [true, false])

  // The Stack panel on the worker's branch row: it runs on B's machine
  await wRow.click()
  await detail.locator('.detail-path', { hasText: BRANCH }).waitFor({ timeout: 10_000 })
  const stackBtn = detail.locator('.panel-btn', { hasText: /^Stack/ })
  check('the worker row has a Stack panel', await until(() => stackBtn.count(), 1, 10_000), 1)
  await stackBtn.click()
  const stackPanel = detail.locator('.env-panel:visible')
  await stackPanel.locator('button', { hasText: /^Start$/ }).click()
  check('its links say they open on Server B', await until(() => stackPanel.locator('.stack-links', { hasText: 'opens on Server B' }).count(), 1, 20_000), 1)
  check("the stack runs on B's machine, not A's", [readdirSync(B.dockerState).length, readdirSync(A.dockerState).length], [1, 0])
  await stackPanel.locator('button', { hasText: /^Stop$/ }).click()
  check('Stop stops it on B', await until(() => readdirSync(B.dockerState).length, 0, 20_000), 0)
  check('and the panel offers Start again', await until(() => stackPanel.locator('button', { hasText: /^Start$/ }).count(), 1, 20_000), 1)
  await stackBtn.click()

  // ---- 6. Its first session on the worker ----------------------------------------------------

  await wRow.click()
  await detail.locator('.detail-path', { hasText: BRANCH }).waitFor({ timeout: 10_000 })
  const sessionOf = async () => (await rowOf())?.sessions?.[0]
  const sid = await until(async () => typeof (await sessionOf())?.ptyId === 'string', true, 10_000).then(async () => (await sessionOf())?.id)
  const term = () => win.evaluate((id) => window.__terminals.readTerminal(id, 60) ?? '', sid)
  const attachedToItsPty = async () => {
    const pty = await win.evaluate((id) => window.__terminals.attachedPty(id), sid)
    return pty !== null && pty === (await sessionOf())?.ptyId
  }
  check('the worker session is attached to its pty', await until(attachedToItsPty, true), true)
  check("its terminal shows the fake agent's banner", await until(async () => (await term()).includes(BANNER), true), true)
  await detail.locator('.terminal-pane:visible .terminal-host').click()
  await win.keyboard.type('hello')
  await win.keyboard.press('Enter')
  check('typing hello comes back', await until(async () => (await term()).includes('ECHO:hello'), true), true)

  // ---- 7. B offline, then back --------------------------------------------------------------

  // 7a. The link to B cut (the proxy drops it and stops listening), B still running: its session
  // runs on, and once the link is back the terminal attaches to the same pty again.
  const pane = detail.locator('.terminal-pane:visible')
  const offlineChecks = async (why) => {
    check(`${why}: within 15 s the row is greyed (worker-offline)`, await until(() => wRow.evaluate((el) => el.classList.contains('worker-offline')), true, 15_000), true)
    check(`${why}: the pane says Worker server Server B is offline`, await until(async () => (await pane.locator('.reconnecting-overlay .reconnecting-title').textContent().catch(() => null)) ?? null, 'Worker server Server B is offline', 5000), 'Worker server Server B is offline')
    check(`${why}: no Process exited and no Restart`, [await detail.locator('.exited-overlay').count(), await detail.getByText('Process exited').count(), await detail.getByRole('button', { name: /^Restart/ }).count()], [0, 0, 0])
    check(`${why}: the row's dot is quiet (idle), not running or needing you`, await until(() => wRow.locator('.wt-dot, .wt-attn').first().getAttribute('class'), 'wt-dot idle', 5000), 'wt-dot idle')
    check(`${why}: the session tab shows no working or attention badge`, await detail.locator('.session-tab .badge-working, .session-tab .badge-attention').count(), 0)
    check(`${why}: New session is disabled`, await until(() => detail.locator('button.session-add:not(.session-add-more)').isDisabled().catch(() => null), true, 5000), true)
    // 2c-2b: the Stack button stays (the last status), disabled
    check(`${why}: the Stack button stays, disabled`, await until(async () => [await stackBtn.count(), await stackBtn.isDisabled().catch(() => null)], [1, true], 5000), [1, true])
  }
  const ptyBefore = (await sessionOf())?.ptyId
  await proxy.cut()
  await offlineChecks('link cut')
  await wRow.click({ button: 'right' })
  check('an offline worker row offers no Run workflow', await until(async () => (await win.locator('.wt-context-menu [role=menuitem]').allTextContents()).filter((t) => /Run workflow/.test(t)).length, 0, 3000), 0)
  if (await win.locator('.detail-menu-backdrop').count()) await win.locator('.detail-menu-backdrop').first().click()
  check('the worker shows Offline in Servers', await (async () => {
    await openServers()
    const offlineText = await until(async () => /Offline/.test((await workerRow.textContent()) ?? ''), true, 5000)
    await wRow.click()
    await until(() => settings.isVisible(), false)
    return offlineText
  })(), true)
  await proxy.restore()
  check('link back: within 30 s the overlay goes', await until(() => pane.locator('.reconnecting-overlay').count(), 0, 30_000), 0)
  check('and the row is no longer greyed', await until(() => wRow.evaluate((el) => el.classList.contains('worker-offline')), false, 5000), false)
  check('the terminal attaches again, to the same pty', [await until(attachedToItsPty, true, 15_000), (await sessionOf())?.ptyId === ptyBefore], [true, true])
  check('the banner is in the replay', await until(async () => (await term()).includes(BANNER), true), true)
  await detail.locator('.terminal-pane:visible .terminal-host').click()
  await win.keyboard.type('again')
  await win.keyboard.press('Enter')
  check('typing comes back after the reattach', await until(async () => (await term()).includes('ECHO:again'), true), true)

  // 7b. B itself stopped (its pid), then started again on the same port: its sessions ended with
  // it, so the row comes back unloaded with its session saved, and Load starts it again.
  await stopDaemon(B)
  await offlineChecks('B stopped')
  await startDaemon(B)
  check('B started again: within 30 s the row is no longer greyed', await until(() => wRow.evaluate((el) => el.classList.contains('worker-offline')), false, 30_000), false)
  const loadButton = detail.locator('button', { hasText: /^Load session/ })
  check('the worktree is unloaded with its session saved; Load session is enabled', await until(async () => (await loadButton.count()) === 1 && (await loadButton.isEnabled()), true, 15_000), true)
  const agentsBefore = agentCount()
  await loadButton.click()
  check('Load session starts its agent on B again', await until(() => agentCount(), agentsBefore + 1, 15_000), agentsBefore + 1)
  check('the terminal attaches to the new pty', await until(attachedToItsPty, true, 15_000), true)
  check('and shows the banner', await until(async () => (await term()).includes(BANNER), true), true)

  // ---- 8. Changes on the worker row ------------------------------------------------------------

  writeFileSync(join(workerPath, 'worker-file.txt'), 'from the worker\n')
  await detail.locator('.panel-btn', { hasText: /^(Changes|1 file)/ }).click()
  check('the Changes tab lists the new file', await until(() => detail.locator('.changes-file-row', { hasText: 'worker-file.txt' }).count(), 1, 15_000), 1)
  await detail.locator('.panel-btn', { hasText: /file|Changes/ }).first().click()

  // ---- 9. Delete the worker worktree --------------------------------------------------------

  // 2c-2b: its stack ran (on B), so B's plan has the stack as an item: the confirm is the window's own, a box per item
  await detail.locator('.btn-icon[title="Worktree actions"]').click()
  await detail.locator('.detail-menu-item', { hasText: 'Delete worktree…' }).click()
  const teardown = win.locator('.teardown-prompt')
  await teardown.waitFor({ timeout: 10_000 })
  check('Delete asks first', (await teardown.innerText()).includes(`Delete worktree “${BRANCH}”?`), true)
  check("and offers B's stack as a box", (await teardown.locator('.teardown-item').allTextContents()).map((t) => t.trim().startsWith('Tear down the dev stack “trek-')), [true])
  await teardown.locator('button.primary').click()
  check('the row goes', await until(() => wRow.count(), 0, 20_000), 0)
  check('and the folder is gone', await until(() => existsSync(workerPath), false, 10_000), false)

  // ---- 10. Detach B -------------------------------------------------------------------------

  await openServers()
  await workerRow.locator('button', { hasText: 'Detach…' }).click()
  check('Detach (confirmed): "No worker servers yet."', await until(() => settings.getByText('No worker servers yet.').count(), 1, 15_000), 1)
  check('Detach asked first', (await app.evaluate(() => globalThis.__dialogs)).some((d) => d.message === 'Detach Server B?'), true)
  check("A's project has no workers", 'workers' in (await project()), false)

  // ---- 11. No errors ------------------------------------------------------------------------

  const heldAtEnd = await Promise.all(app.windows().map((w) => w.evaluate(() => [JSON.stringify(window.__store.getState()), document.documentElement.outerHTML].join('\n'))))
  check('still no token in any window at the end', heldAtEnd.some((h) => h.includes(A.token) || h.includes(B.token) || (minted && h.includes(minted))), false)
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
