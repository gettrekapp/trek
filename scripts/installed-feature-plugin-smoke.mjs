// scripts/installed-feature-plugin-smoke.mjs — an installed feature plugin in the real app, end to
// end (installable feature plugins 0c), with the example feature (plugins/example-feature).
//
// Run: npm run smoke:installed-feature-plugin   (builds the app with out/server, then runs this script)
//
// On the run's own Local server, two projects in one window:
//   1. `trek-server plugin add --local <v1>` while the app runs: Settings → Plugins lists Example
//      feature in the Installed group, "Installed on … · not allowed in this app", with Allow and
//      its switch off;
//   2. Allow asks first (its name, version and bundle hash); the app's settings then hold v1's
//      client hash under allowedPlugins.local;
//   3. turned on for the first project: the worktree's header shows the chip with the default greeting,
//      and the server's greet handler answered (data-server="answered"); the greeting set in the
//      plugin's own settings page shows on the chip;
//   4. MCP: the first project's trek-dev endpoint lists example_feature_echo and answers it with the
//      greeting; the second project, where it is off, does not list it;
//   5. v2 (its version bumped in manifest.ts, as an author would: both bundles carry it, so the
//      client hash changes): "Updated · allow again", the chip gone; Allow again: the chip back,
//      Settings shows 1.0.1;
//   6. removed: the chip, the row and the MCP tool are gone;
//   7. a server-only feature whose setup throws: "Failed on the server: … broken on purpose" with
//      Retry; Retry leaves it failed with the same reason;
//   8. no error dialogs, no console or page errors.
//
// Sessions run a fake agent (it records its arguments: the trek-dev MCP config is among them). The
// teardown (scripts/smokeTeardown.mjs) always stops the run's server and the fake agents. The app is
// launched with a temp HOME and a temp --user-data-dir. Prints FEATURE PLUGIN SMOKE PASS (n checks)
// or FEATURE PLUGIN SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { openPlugin, openSettingsTab, showPluginList } from './smokeSettings.mjs'
import { _electron as electron } from 'playwright-core'
import electronPath from 'electron'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { sha256Hex } from '../src/renderer/src/plugins/installedLoader.ts'
import { buildFeaturePlugin } from '../packages/plugin-sdk/build.mjs'
import { buildExampleFeature } from '../plugins/example-feature/build.mjs'
import { localTeardown, makeFinish } from './smokeTeardown.mjs'
import { writeFakeAgent } from './fakeAgent.mjs'
import { SMOKE_SHELL, homeEnv, smokeLocalProfile } from './smokeShell.mjs'
import { realPath } from '../src/host/pathContainment.ts'

const WATCHDOG_MS = 240_000
const ID = 'example-feature'
const NAME = 'Example feature'
const DEFAULT_GREETING = 'Hello from the example feature'
const GREETING = 'Hi from the smoke'
const TOOL = 'example_feature_echo'
const BROKEN_ID = 'broken-feature'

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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-feature-plugin-smoke-')))
const home = join(work, 'home')
const userData = join(work, 'user-data')
const profile = smokeLocalProfile(home, 'dev')
const logPath = join(profile, 'server.log')
const agentPids = join(work, 'agent-pids')
// Each launch's arguments, one JSON line each: the trek-dev MCP config (--mcp-config <file>) is there.
const agentArgs = join(work, 'agent-args')
// From here on, the work dir goes on exit, whatever throws. The fake agents' command lines name the work dir.
const { info, teardown } = localTeardown({ root, home, work, agentPids, isAgent: (command) => command.includes(work) })
mkdirSync(profile, { recursive: true })

const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(agentPids)}, process.pid + '\\n')`,
    `appendFileSync(${JSON.stringify(agentArgs)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
    "console.log('FAKE_AGENT ready')",
    'setTimeout(() => {}, 300_000)'
  ].join('\n')
)
writeFileSync(join(profile, 'config.json'), JSON.stringify({ repos: [], llm: { providers: { claude: { command: fakeAgent } } } }))

const makeRepo = (name) => {
  const path = join(work, 'repos', name)
  execFileSync('git', ['init', '-q', '-b', 'main', path])
  writeFileSync(join(path, 'file.txt'), 'one\n')
  execFileSync('git', ['-C', path, '-c', 'user.name=s', '-c', 'user.email=s@s', 'add', '.'])
  execFileSync('git', ['-C', path, '-c', 'user.name=s', '-c', 'user.email=s@s', 'commit', '-q', '-m', 'init'])
  return path
}
const repoOne = makeRepo('one')
const repoTwo = makeRepo('two')

// v1: the example as it is.
const v1Dir = join(work, 'v1')
const v1 = await buildExampleFeature({ outDir: v1Dir, onWarning: () => {} })
const v1Sha = await sha256Hex(v1.client)

// v2: the example's sources copied and its version bumped in manifest.ts, as an author releases
// one (both bundles import manifest.ts; buildFeaturePlugin refuses a package whose bundles declare
// another version than its manifest, which the app would refuse to load).
const v2Src = join(work, 'v2-src')
const exampleDir = join(root, 'plugins', 'example-feature')
for (const part of ['manifest.ts', 'client', 'server']) cpSync(join(exampleDir, part), join(v2Src, part), { recursive: true })
const v2ManifestPath = join(v2Src, 'manifest.ts')
const v2ManifestText = readFileSync(v2ManifestPath, 'utf8').replace("version: '1.0.0'", "version: '1.0.1'")
if (!v2ManifestText.includes("version: '1.0.1'")) throw new Error("the example's manifest.ts has no version: '1.0.0' to bump")
writeFileSync(v2ManifestPath, v2ManifestText)
const { manifest: v2Manifest } = await import(pathToFileURL(v2ManifestPath).href)
const v2Dir = join(work, 'v2')
const v2 = await buildFeaturePlugin({
  manifest: v2Manifest,
  client: join(v2Src, 'client', 'index.tsx'),
  server: join(v2Src, 'server', 'index.ts'),
  outDir: v2Dir,
  onWarning: () => {}
})
const v2Sha = await sha256Hex(v2.client)
if (v2Sha === v1Sha) throw new Error("v2's client bundle is v1's: the version bump did not reach it")

// broken: a server-only feature whose setup throws.
const brokenSrc = join(work, 'broken-src')
mkdirSync(join(brokenSrc, 'server'), { recursive: true })
const brokenManifest = { id: BROKEN_ID, version: '1.0.0', name: 'Broken feature', description: 'Its setup throws, on purpose.', type: 'feature', contract: 1 }
writeFileSync(
  join(brokenSrc, 'server', 'index.ts'),
  `import { defineServerPlugin } from '@gettrek/plugin-sdk/server'
export default defineServerPlugin({
  manifest: ${JSON.stringify(brokenManifest)},
  setup() {
    throw new Error('broken on purpose')
  }
})
`
)
const brokenDir = join(work, 'broken')
await buildFeaturePlugin({ manifest: brokenManifest, server: join(brokenSrc, 'server', 'index.ts'), outDir: brokenDir, onWarning: () => {} })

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

const env = {
  ...process.env,
  ...homeEnv(home),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
  ...(SMOKE_SHELL ? { SHELL: SMOKE_SHELL } : {}),
  TREK_NO_WINDOW_RESTORE: '1',
  TREK_NO_UPDATE_CHECK: '1'
}
delete env.TREK_NO_LOCAL_SERVER
delete env.TREK_LOCAL_PROFILE
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL

/** `trek-server plugin <args> --local` on the run's Local server's data dir, as a person would run it. */
const pluginCommand = (...args) => {
  const run = spawnSync(electronPath, [join(root, 'out', 'server', 'trek-server.cjs'), 'plugin', ...args, '--local', '--local-profile', 'dev'], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30_000
  })
  if (run.status !== 0) console.error(`trek-server plugin ${args.join(' ')}: ${run.stdout}${run.stderr}`)
  return run.status
}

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
const finish = makeFinish({
  getApp: () => app,
  beforeClose: () => sdk?.close(),
  teardown: () => teardown(() => {}),
  report: (reason) => {
    const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
    const code = reason ? 1 : exitCode
    console.log(
      code === 0
        ? `FEATURE PLUGIN SMOKE PASS (${checks.length} checks)`
        : `FEATURE PLUGIN SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
    )
    return code
  }
})
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

try {
  // ---- The app, its Local server, two projects -------------------------------------------------

  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const local = (await until(() => !!info(), true, 20_000)) && info()
  if (!local) throw new Error(`no local.json; server.log:\n${existsSync(logPath) ? readFileSync(logPath, 'utf8') : '(none)'}`)

  sdk = new ServerConnection({ url: `ws://127.0.0.1:${local.port}`, token: local.token, createSocket: globalSocketFactory, client: 'feature-plugin-smoke' })
  sdk.connect()
  if ((await until(() => sdk.status, 'connected', 10_000)) !== 'connected') throw new Error(`the SDK never connected to the Local server (${sdk.status})`)
  for (const path of [repoOne, repoTwo]) await sdk.request('server.addRepo', { path })
  const { projectId: first } = await sdk.request('project.create', { name: 'first', repositories: [{ path: repoOne, name: 'one' }] })
  const { projectId: second } = await sdk.request('project.create', { name: 'second', repositories: [{ path: repoTwo, name: 'two' }] })

  const sw = win.locator('.server-window')
  // The window shows a project once the store holds that project (by its name: a project file has
  // no id) and its rows are drawn: a row alone could be the previous project's.
  const show = async (projectId, name) => {
    await win.evaluate((id) => window.__store.getState().setServerWindow({ serverEntryId: 'local', projectId: id }), projectId)
    await win.waitForFunction(
      ({ id, name }) => {
        const state = window.__store.getState()
        return state.serverWindow?.projectId === id && state.project?.name === name && !!document.querySelector('.server-window .wt-row')
      },
      { id: projectId, name },
      { timeout: 15_000 }
    )
  }
  const settings = sw.locator('.settings-panel')
  const openPlugins = async () => {
    if (!(await settings.isVisible())) await sw.locator('.sidebar button[title="App settings"]').click()
    await settings.waitFor({ timeout: 5000 })
    await openSettingsTab(settings, 'Plugins')
    // A narrow panel (CI's smaller screens) keeps a row's detail open over the list.
    await showPluginList(settings)
  }
  const row = (id) => settings.locator(`.plugins-list [data-plugin="${id}"]`)
  // Each reads the row as it is now (null when there is none): a locator's own reads would wait for it.
  const rowLine = (id) => row(id).evaluateAll((els) => els[0]?.querySelector('.plugins-row-line')?.textContent ?? null)
  const rowGroup = (id) => row(id).evaluateAll((els) => els[0]?.closest('.plugins-group')?.querySelector('.plugins-group-head')?.textContent ?? null)
  const rowButtons = (id) => row(id).locator('button.plugins-action').allTextContents()
  const rowSwitch = (id) => row(id).locator('input.plugin-switch')
  // The chip is in the selected worktree's header (WorktreeDetail), which Settings covers: it is read
  // with Settings closed and the project's main worktree open.
  const chip = sw.locator('.example-feature-chip')
  const closeSettings = async () => {
    if (await settings.isVisible()) await sw.locator('.sidebar button[title="App settings"]').click()
    await settings.waitFor({ state: 'hidden', timeout: 5000 })
    await sw.locator('.wt-row').first().click()
  }
  const chipState = async () => ((await chip.count()) === 0 ? null : { text: await chip.first().textContent(), server: await chip.first().getAttribute('data-server') })
  /** The chip as the worktree's header shows it (Settings closed), then Settings → Plugins again. */
  const chipShown = async (expected) => {
    await closeSettings()
    const value = await until(chipState, expected)
    await openPlugins()
    return value
  }
  const projectSnapshot = async (projectId) => {
    const topic = `project:${projectId}`
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const dialogs = () => app.evaluate(() => globalThis.__dialogs)
  const allowed = () => {
    try {
      return JSON.parse(readFileSync(join(userData, 'app-settings.json'), 'utf8')).allowedPlugins ?? {}
    } catch {
      return {}
    }
  }

  // The trek-dev MCP endpoint of a project, as an agent gets it: a session's --mcp-config file.
  const launches = () => (existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  const mcpFor = async (projectId) => {
    const before = launches().length
    await sdk.request('session.start', { projectId, worktreeId: null, cols: 80, rows: 24 })
    await until(() => launches().length > before, true, 15_000)
    const args = launches().at(-1) ?? []
    const config = args[args.indexOf('--mcp-config') + 1]
    if (!args.includes('--mcp-config') || !config) throw new Error(`the fake agent was not launched with --mcp-config: ${JSON.stringify(args)}`)
    const trekDev = JSON.parse(readFileSync(config, 'utf8')).mcpServers['trek-dev']
    let rpcId = 1
    return async (method, params) => {
      const res = await fetch(trekDev.url, {
        method: 'POST',
        headers: { ...trekDev.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json?.result === undefined) throw new Error(`trek-dev MCP ${method} failed: HTTP ${res.status}${json?.error?.message ? `: ${json.error.message}` : ''}`)
      return json.result
    }
  }
  const listsTool = async (mcp) => (await mcp('tools/list', {})).tools.some((t) => t.name === TOOL)

  await win.evaluate(async (projectId) => {
    await window.api.openServerProject('local', projectId, 'first', 'Local')
  }, first)
  await show(first, 'first')

  // ---- 1. Installed while the app runs: listed, not allowed ------------------------------------

  check('trek-server plugin add --local installs the example feature (v1)', pluginCommand('add', v1Dir), 0)
  check(
    "the SDK's welcome lists it, with v1's client hash",
    await until(() => (sdk.welcome?.plugins ?? []).filter((p) => p.id === ID).map((p) => [p.type, p.version, p.clientSha256]), [['feature', '1.0.0', v1Sha]]),
    [['feature', '1.0.0', v1Sha]]
  )
  await openPlugins()
  const serverName = sdk.welcome?.serverName || 'this server'
  check(
    'Settings → Plugins lists it in the Installed group, not allowed in this app, with Allow',
    [await until(() => row(ID).count(), 1), await rowGroup(ID), await row(ID).locator('.plugins-row-name').textContent(), await rowLine(ID), await rowButtons(ID)],
    [1, 'Installed · 1', NAME, `Installed on ${serverName} · not allowed in this app`, ['Allow']]
  )
  check(
    'its Allow button is named for it, and its switch is off',
    [await row(ID).getByRole('button', { name: `Allow ${NAME}`, exact: true }).count(), await rowSwitch(ID).isChecked()],
    [1, false]
  )
  check('nothing is allowed yet, and no chip shows', [allowed(), await chipShown(null)], [{}, null])

  // ---- 2. Allow: asked first, then v1's hash is kept -------------------------------------------

  await row(ID).getByRole('button', { name: `Allow ${NAME}`, exact: true }).click()
  const allowAsked = async (version, sha) =>
    (await dialogs()).filter((d) => d.message === `Allow "${NAME}" ${version} in this app?` && typeof d.detail === 'string' && d.detail.includes(`Bundle SHA-256: ${sha}`)).length
  check('Allow asks first, naming the plugin, its version and its bundle hash', await until(() => allowAsked('1.0.0', v1Sha), 1), 1)
  check("the app's settings keep v1's client hash for the Local server", await until(() => allowed().local?.[ID] ?? null, v1Sha), v1Sha)
  check(
    'it loads: listed as a plugin that is off in this project, Allow gone',
    [await until(async () => /^Off · \d+$/.test((await rowGroup(ID)) ?? ''), true), await until(() => rowButtons(ID), []), await rowSwitch(ID).isChecked()],
    [true, [], false]
  )

  // ---- 3. On for the first project: the chip, the handler, the greeting ------------------------

  await rowSwitch(ID).click()
  check('its switch turns it on for the first project', await until(() => rowSwitch(ID).isChecked(), true), true)
  check(
    "the worktree's header shows the chip with the default greeting, and greet answered",
    await chipShown({ text: DEFAULT_GREETING, server: 'answered' }),
    { text: DEFAULT_GREETING, server: 'answered' }
  )
  await openPlugin(settings, ID)
  const greetingInput = settings.locator('.example-feature-settings label input')
  check("its settings page shows in the plugin's detail", await until(() => greetingInput.count(), 1), 1)
  await greetingInput.fill(GREETING)
  await greetingInput.press('Enter')
  // Committed (Enter) and on the server before the chip is looked at: closing Settings unmounts the field.
  await until(async () => (await projectSnapshot(first))?.settings?.exampleFeatureGreeting ?? null, GREETING)
  check('the greeting set in its settings shows on the chip', await chipShown({ text: GREETING, server: 'answered' }), { text: GREETING, server: 'answered' })
  check(
    "and is the project's setting on the server",
    await until(async () => (await projectSnapshot(first))?.settings?.exampleFeatureGreeting ?? null, GREETING),
    GREETING
  )

  // ---- 4. MCP: listed and answered where it is on; not listed where it is off ------------------

  const mcpFirst = await mcpFor(first)
  check('the first project lists example_feature_echo', await until(() => listsTool(mcpFirst), true), true)
  const echoed = await mcpFirst('tools/call', { name: TOOL, arguments: { text: 'ping' } })
  check('a call answers with the echo and the greeting', [echoed.isError ?? false, JSON.parse(echoed.content?.[0]?.text ?? 'null')], [false, { echo: 'ping', greeting: GREETING }])
  const mcpSecond = await mcpFor(second)
  check('the second project, where it is off, does not list it', await listsTool(mcpSecond), false)

  // ---- 5. Update: allowed again, then the new version runs -------------------------------------

  check('trek-server plugin add --local installs v2 over it', pluginCommand('add', v2Dir), 0)
  check(
    "the SDK's welcome lists v2's hash",
    await until(() => (sdk.welcome?.plugins ?? []).filter((p) => p.id === ID).map((p) => [p.version, p.clientSha256]), [['1.0.1', v2Sha]]),
    [['1.0.1', v2Sha]]
  )
  check(
    'its row says "Updated · allow again", with Allow',
    [await until(() => rowLine(ID), 'Updated · allow again'), await rowGroup(ID), await rowButtons(ID)],
    ['Updated · allow again', 'Installed · 1', ['Allow']]
  )
  check('the chip is gone', await chipShown(null), null)
  check("the app still keeps v1's hash", allowed().local?.[ID] ?? null, v1Sha)
  await showPluginList(settings)
  await row(ID).getByRole('button', { name: `Allow ${NAME}`, exact: true }).click()
  check('Allow again asks for 1.0.1, with its new hash', await until(() => allowAsked('1.0.1', v2Sha), 1), 1)
  check("the app's settings keep v2's hash", await until(() => allowed().local?.[ID] ?? null, v2Sha), v2Sha)
  check('the chip is back, with the greeting, and greet answered', await chipShown({ text: GREETING, server: 'answered' }), { text: GREETING, server: 'answered' })
  await openPlugin(settings, ID)
  check('Settings shows 1.0.1', await until(() => settings.locator('.plugins-detail .plugins-version').textContent().catch(() => null), '1.0.1 · Installed'), '1.0.1 · Installed')
  check('v2 still answers on MCP', JSON.parse((await mcpFirst('tools/call', { name: TOOL, arguments: { text: 'pong' } })).content?.[0]?.text ?? 'null'), { echo: 'pong', greeting: GREETING })

  // ---- 6. Removed: chip, row and tool gone ------------------------------------------------------

  check('trek-server plugin remove --local removes it', pluginCommand('remove', ID), 0)
  check('the chip is gone', await chipShown(null), null)
  check('its row is gone', await until(() => row(ID).count(), 0), 0)
  check('the MCP tool is no longer listed', await until(() => listsTool(mcpFirst), false), false)

  // ---- 7. A server-only feature whose setup throws: failed, Retry keeps it failed --------------

  check('trek-server plugin add --local installs the broken feature', pluginCommand('add', brokenDir), 0)
  const FAILED_LINE = 'Failed on the server: its setup failed: broken on purpose'
  // The server's log line for each failed setup: Retry must run setup again, not only re-read the state.
  const setupFailures = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter((l) => l.includes(`installed plugin ${BROKEN_ID} not running`) && l.includes('broken on purpose')).length : 0)
  check('its row says it failed on the server, with the reason', await until(() => rowLine(BROKEN_ID), FAILED_LINE), FAILED_LINE)
  check('with Retry, and the switch for the project', [await rowButtons(BROKEN_ID), await rowSwitch(BROKEN_ID).count()], [['Retry'], 1])
  const failuresBefore = await until(async () => setupFailures() >= 1, true).then(setupFailures)
  await showPluginList(settings)
  await row(BROKEN_ID).getByRole('button', { name: 'Retry Broken feature', exact: true }).click()
  check('Retry runs its setup again (the server logs the failure once more)', await until(() => setupFailures() > failuresBefore, true), true)
  // Its button back once the retry is done; the line re-read after the status that follows it.
  await until(() => row(BROKEN_ID).getByRole('button', { name: 'Retry Broken feature', exact: true }).isEnabled(), true)
  await sleep(500)
  check('Retry leaves it failed with the same reason', [await rowLine(BROKEN_ID), await rowButtons(BROKEN_ID)], [FAILED_LINE, ['Retry']])
  const status = await sdk.request('plugins.status', {}).catch((err) => ({ error: String(err) }))
  const brokenStatus = (status.plugins ?? []).find((p) => p.id === BROKEN_ID)
  check("plugins.status says failed, with setup's error", [brokenStatus?.state, brokenStatus?.reason], ['failed', 'its setup failed: broken on purpose'])

  // ---- 8. No errors ------------------------------------------------------------------------------

  const errorBoxes = (await dialogs()).filter((d) => d.type === 'error')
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
