// scripts/port-forward-smoke.mjs — remote stack port forwarding in a window (spec 2026-12-16): the main checkout's
// Docker panel forwards a compose port of the server's to this computer, and Stop lets it go.
//
// Run: npm run smoke:port-forward   (builds the app and the server, then runs this script)
//
// A trek-server runs in this process from server/src (scripts/tunnelTestServer.mjs) on loopback, with a real temp git
// repo as its project and a fake machine: no dev stack, and a "docker" that publishes port P (free on this computer)
// for the service `web` under the repo. The server's test-only tunnelConnect sends each tunnel to a tiny HTTP target
// on another port, which answers `host=<Host>`. A stub docker and colima come first on PATH, for the server and the
// app: `docker ps -a` (the Docker panel's list) fails, so nothing here reaches a real docker. The built app runs with
// a temp HOME and --user-data-dir, no Local server; the server is saved as a remote entry and the project's window
// opens. It checks:
//   - the window's features: docker and portForward on;
//   - the main checkout's Docker panel says docker is unavailable, and still shows its Ports row: `web localhost:P`;
//   - Forward ports (double-clicked, asked once): the panel says it forwards P; a GET to 127.0.0.1:P from this process (Host localhost:P) reaches
//     the target through the tunnel, Host kept;
//   - Stop: Forward ports is back, and 127.0.0.1:P refuses connections;
//   - the renderer never holds the token; no console or page errors.
//
// Prints PORT FORWARD SMOKE PASS (n checks) or PORT FORWARD SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeApp } from './smokeTeardown.mjs'
import { freePort, startTunnelServer } from './tunnelTestServer.mjs'
import { realPath } from '../src/host/pathContainment.ts'

// The stub tools below are sh scripts, and the forwarder's own tests cover Windows
if (process.platform === 'win32') {
  console.log('PORT FORWARD SMOKE SKIP (the stub docker is a shell script)')
  process.exit(0)
}

const WATCHDOG_MS = 120_000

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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-port-forward-smoke-')))
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const stubs = join(work, 'stubs')
for (const dir of [appHome, userData, stubs]) mkdirSync(dir, { recursive: true })
// No real docker or colima: each stub fails (the server's in-process calls and the app's, through PATH)
for (const tool of ['docker', 'colima']) {
  writeFileSync(join(stubs, tool), `#!/bin/sh\necho "Cannot connect to the ${tool} daemon (smoke stub)" >&2\nexit 1\n`, { mode: 0o755 })
}
process.env.PATH = `${stubs}${delimiter}${process.env.PATH}`

/** GET http://127.0.0.1:<port>/ with Host localhost:<port>: the body, or the error's code */
const get = (port) =>
  new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: `localhost:${port}` }, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve(body))
      res.on('error', (e) => resolve(e.code ?? String(e)))
    })
    req.setTimeout(5000, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })))
    req.on('error', (e) => resolve(e.code ?? String(e)))
    req.end()
  })
/** A plain TCP connect to 127.0.0.1:<port>: 'connected' or the error's code */
const tcpConnect = (port) =>
  new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port })
    s.once('connect', () => {
      s.destroy()
      resolve('connected')
    })
    s.once('error', (e) => resolve(e.code ?? String(e)))
  })

const afters = []
let app = null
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
  await closeApp(app)
  // The server, its target and its temp dir (tunnelTestServer's own teardown), last registered first
  for (const fn of afters.reverse()) {
    try {
      await fn()
    } catch (err) {
      console.error('[teardown]', err)
    }
  }
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `PORT FORWARD SMOKE PASS (${checks.length} checks)` : `PORT FORWARD SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
  process.exit(exitCode)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(`interrupted (${signal})`))
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

try {
  // ---- 1. The server, in this process; port P published under its repo ---------------------------------

  const forwardPort = await freePort()
  let targetPort = 0
  const server = await startTunnelServer(
    { after: (fn) => afters.push(fn) },
    // Every tunnel goes to the target, whatever port it names (P is this computer's, for the forwarder)
    { tunnelConnect: () => connect({ host: '127.0.0.1', port: targetPort }) }
  )
  targetPort = server.targetPort
  server.published.splice(0, server.published.length, forwardPort)
  const ports = await server.mainSocket()
  check("tunnel.ports lists P as the repo's web service", (await ports.request('tunnel.ports', { projectId: server.projectId, worktreeId: server.worktreeId })).result, { ports: [{ port: forwardPort, label: 'web' }] })
  ports.ws.close()
  check('nothing listens on P on this computer yet', await tcpConnect(forwardPort), 'ECONNREFUSED')

  // ---- 2. The app, with the server saved, and the project's window -------------------------------------

  const env = { ...process.env, HOME: appHome, XDG_DATA_HOME: join(appHome, '.local', 'share'), TREK_NO_LOCAL_SERVER: '1', TREK_NO_WINDOW_RESTORE: '1', TREK_NO_UPDATE_CHECK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: ['out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const entry = await win.evaluate(([u, t]) => window.api.appServers.save({ name: 'Remote', url: u, token: t }), [server.url, server.token])
  check("main's connection to the server is up", await until(async () => (await win.evaluate(() => window.api.appServers.links())).servers.find((s) => s.id === entry.id)?.status ?? null, 'connected'), 'connected')
  await win.evaluate(async ([id, pid]) => {
    const { opened } = await window.api.openServerProject(id, pid, 'P', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, server.projectId])
  const rows = win.locator('.server-window .wt-row')
  await until(() => rows.count(), 1)
  check("the window's features: docker and portForward", await until(() => win.evaluate(() => {
    const f = window.__features()
    return [f.docker, f.portForward]
  }), [true, true]), [true, true])

  // ---- 3. The main checkout's Docker panel: its Ports row --------------------------------------------

  const detail = win.locator('.server-window .detail')
  // Docker, Env and Stack sit behind the Run button when a worktree has two or more of them.
  const openRun = async () => {
    if ((await detail.locator('.run-btn').count()) && !(await detail.locator('.run-menu:not(.closed)').count())) await detail.locator('.run-btn').click()
  }
  // The detail re-renders just after a worktree is selected, which closes an open Run menu: open it again and retry.
  const runClick = async (target) => {
    for (let attempt = 0; ; attempt++) {
      await openRun()
      try {
        await target.click({ timeout: 3000 })
        return
      } catch (err) {
        if (attempt >= 5) throw err
      }
    }
  }
  await rows.first().click()
  await detail.locator('.detail-path', { hasText: server.repo }).waitFor({ timeout: 10_000 })
  await runClick(detail.locator('.panel-btn', { hasText: 'Docker' }))
  const dockerPanel = detail.locator('.docker-panel')
  check('the Docker panel says docker is unavailable (the stub fails)', await until(() => dockerPanel.locator('.error').count(), 1), 1)
  const portsRow = dockerPanel.locator('.docker-ports-row')
  check('and still shows its Ports row: web on P', await until(async () => ((await portsRow.count()) ? (await portsRow.locator('a').allTextContents()) : []), [`web localhost:${forwardPort}`]), [`web localhost:${forwardPort}`])

  // ---- 4. Forward ports, a request through the tunnel, then Stop -------------------------------------

  // A double click asks once: a second request's late answer must not let go of the first's listeners
  await portsRow.locator('button', { hasText: 'Forward ports' }).dblclick()
  check('Forward ports (double-clicked): the panel says it forwards P', await until(async () => ((await portsRow.locator('.muted', { hasText: 'Forwarding' }).count()) ? (await portsRow.locator('.muted', { hasText: 'Forwarding' }).innerText()).includes(String(forwardPort)) : false), true), true)
  check('no port problem is shown', await portsRow.locator('.forward-error').count(), 0)
  check('a GET to 127.0.0.1:P reaches the target through the tunnel, Host kept', await until(() => get(forwardPort), `host=localhost:${forwardPort}`), `host=localhost:${forwardPort}`)
  check('and a second one too', await get(forwardPort), `host=localhost:${forwardPort}`)
  await portsRow.locator('button', { hasText: /^Stop$/ }).click()
  check('Stop: Forward ports is back', await until(() => portsRow.locator('button', { hasText: 'Forward ports' }).count(), 1), 1)
  check('and 127.0.0.1:P refuses connections', await until(() => get(forwardPort), 'ECONNREFUSED'), 'ECONNREFUSED')

  check('the renderer never holds the token', await win.evaluate((t) => JSON.stringify(window.__store.getState()).includes(t) || document.documentElement.outerHTML.includes(t), server.token), false)
  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
