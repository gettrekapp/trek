// scripts/server-workflows-decide-smoke.mjs — a Decide step on the Workflows page, answered by Jev and then by the agent.
//
// Run: npm run smoke:server-workflows-decide   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` with its own HOME; Jev is a local HTTP server (TREK_TYPESAFE_URL), the agent
// a script named as Claude's command that answers `-p` calls from stdin. No real TypeSafe, Claude, gh or
// network. The built app runs with a temp HOME and --user-data-dir. Builds Run by hand → Decide (bug /
// feature) → Set tag ×2 in the UI, then runs it twice: with a TypeSafe key (Jev answers bug) and without
// (the agent answers feature). Checks: the TypeSafe key saved and removed under Settings → Plugins,
// the Decide palette group, option keys renamed with their
// connections, State checkboxes, "Auto uses" following the key, the path each run takes, the card's
// answer and confidence, the probability bars, who answered, the tags set, no page errors.
//
// Prints SERVER WORKFLOWS DECIDE SMOKE PASS (n checks) or SERVER WORKFLOWS DECIDE SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { closeApp, killIfOurs } from './smokeTeardown.mjs'
import { openPlugin, openSettingsTab } from './smokeSettings.mjs'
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
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-workflows-decide-smoke-')))
const serverHome = join(work, 'server-home')
const appHome = join(work, 'app-home')
const userData = join(work, 'user-data')
const data = join(work, 'data')
for (const dir of [serverHome, appHome, userData, data]) mkdirSync(dir, { recursive: true })
const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '--allow-empty', '-m', 'init')

// The agent: a decide call (`-p`) reads the prompt from stdin and answers in Claude's JSON envelope; anything else idles like a session
const fakeAgent = join(work, 'fake-agent.sh')
const agentPids = join(work, 'agent-pids')
const agentArgs = join(work, 'agent-args')
const agentPrompts = join(work, 'agent-prompts')
writeFileSync(
  fakeAgent,
  `#!/bin/sh
printf '%s\\n' "$*" >> '${agentArgs}'
case " $* " in
  *" -p "*)
    cat >> '${agentPrompts}'
    printf '%s\\n' '{"type":"result","result":"{\\"answer\\":\\"feature\\",\\"confidence\\":0.9,\\"reason\\":\\"sandbox\\"}"}'
    exit 0 ;;
esac
echo $$ >> '${agentPids}'
echo "FAKE_AGENT"
exec sleep 300
`,
  { mode: 0o755 }
)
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
globalThis.__notes = []
Notification.isSupported = () => true
Notification.prototype.show = function () {
  globalThis.__notes.push({ title: this.title, body: this.body, n: this })
}
`
)

// ---- Fake Jev --------------------------------------------------------------

const jevRequests = []
const jev = createHttpServer((req, res) => {
  let body = ''
  req.on('data', (b) => (body += b))
  req.on('end', () => {
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {}
    jevRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body: parsed })
    if (req.method !== 'POST' || req.url !== '/v1/systemone') {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        model: 'jev-latest',
        answers: { decision: { choice: 'bug', confidence: 0.82, probabilities: { bug: 0.82, feature: 0.18 } } },
        usage: { input_tokens: 120, output_tokens: 3 }
      })
    )
  })
})
await new Promise((r) => jev.listen(0, '127.0.0.1', r))
const jevUrl = `http://127.0.0.1:${jev.address().port}`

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
  await new Promise((r) => jev.close(r))
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => command === 'sleep 300', 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(
    exitCode === 0
      ? `SERVER WORKFLOWS DECIDE SMOKE PASS (${checks.length} checks)`
      : `SERVER WORKFLOWS DECIDE SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`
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

try {
  // ---- 1. The server (Jev at the fake), and a project on it -------------------------------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: { ...process.env, HOME: serverHome, XDG_STATE_HOME: join(serverHome, '.local', 'state'), SHELL: '/bin/sh', TREK_TYPESAFE_URL: jevUrl },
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
  sdk = await connect(url, 'server-workflows-decide-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'decide', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  check('the server says what can decide: no key yet, Claude can', await sdk.request('workflow.decideStatus', { projectId }).then((s) => [s.jev, s.agents.includes('claude')]), [false, true])

  // ---- 2. The app and the project's window -------------------------------------------------------------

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
    const { opened } = await window.api.openServerProject(id, pid, 'decide', 'Remote')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: id, projectId: pid })
  }, [entry.id, projectId])
  check('the window lists the worktree', await until(() => win.locator('.server-window .wt-row').count(), 1), 1)
  check("the window's Decide feature follows the capability", await until(() => win.evaluate(() => window.__features().workflowDecide), true), true)

  // ---- 3. Settings → Plugins → TypeSafe: the key saved and removed in the UI -----------------------------

  await win.locator('.server-window .sidebar button[title="App settings"]').click()
  const settings = win.locator('.server-window .settings-panel')
  await settings.waitFor({ timeout: 5000 })
  await openSettingsTab(settings, 'Plugins')
  await openPlugin(settings, 'typesafe')
  const keyRow = settings.locator('.settings-row', { hasText: 'API key' }).filter({ hasText: 'Jev' })
  check('the TypeSafe plugin has a key field, empty', await until(() => keyRow.getByLabel('TypeSafe API key').count(), 1), 1)
  const secrets = join(work, 'secrets.json')
  const storedKey = () => (existsSync(secrets) ? (JSON.parse(readFileSync(secrets, 'utf8')).typesafe ?? null) : null)
  await keyRow.getByLabel('TypeSafe API key').fill('ui-key')
  await keyRow.locator('button', { hasText: 'Save' }).click()
  check('Save stores the key on the server and says so', [await until(() => keyRow.locator('.settings-desc', { hasText: 'A key is set' }).count(), 1), await until(storedKey, 'ui-key')], [1, 'ui-key'])
  check('…the server says it has one', await sdk.request('typesafe.status', {}), { hasKey: true })
  await keyRow.locator('button', { hasText: 'Remove key' }).click()
  check('Remove key takes it away, and the field is back', [await until(() => keyRow.getByLabel('TypeSafe API key').count(), 1), await until(storedKey, null)], [1, null])
  check('…the server has none', await sdk.request('typesafe.status', {}), { hasKey: false })

  // ---- 4. A workflow with a Decide step, built on the canvas ----------------------------------------------

  await win.locator('.server-window .sidebar button.sidebar-nav-row:has(.sidebar-nav-label:text-is("Workflows"))').click()
  const panel = win.locator('.workflows-panel')
  check('the Workflows page opens', await until(() => panel.isVisible(), true), true)
  await panel.locator('.workflows-empty button:has-text("+ New workflow")').click()
  const stored = async () => (await project()).workflows?.[0] ?? null
  check('New saves a workflow', await until(async () => (await stored())?.name ?? null, 'New workflow'), 'New workflow')
  check('…off until it is turned on', (await stored())?.enabled ?? null, false)
  await panel.locator('.settings-tab:text-is("Editor")').click()
  const canvas = panel.locator('.wf-canvas')
  const inspector = panel.locator('.wf-inspector')
  const card = (id) => canvas.locator(`.wf-node[data-step="${id}"]`)
  const stepConfig = async (id) => (await stored())?.nodes.find((n) => n.id === id)?.config ?? null
  const edgeTo = async (id) => (await stored())?.edges.find((e) => e.id === id)?.to.node ?? null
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
  /** Select a step by its card, with every card in view; a click while the view still moves can miss, so it waits for the inspector to show the step */
  const selectCard = async (id) => {
    for (let i = 0; i < 3 && (await inspected()) !== id; i++) {
      await settle()
      await canvas.locator('.react-flow__controls-fitview').click()
      await settle()
      await card(id).click()
      await until(inspected, id, 3000)
    }
    if ((await inspected()) !== id) throw new Error(`could not select ${id}: the inspector shows ${await inspected()}`)
  }
  check('the canvas shows the trigger and End', await until(() => canvas.locator('.wf-node').count(), 2), 2)
  check('the palette has a Decide group', await until(() => panel.locator('.wf-palette-item.group-decide[data-kind="decide.ask"]').count(), 1), 1)

  // Decide from the palette: selected, with a question and two options renamed
  await panel.locator('.wf-palette-item[data-kind="decide.ask"]').click()
  check('a palette click adds a Decide', await until(() => card('decide1').count(), 1), 1)
  check('…selected in the inspector', await until(() => inspector.locator('.wf-inspector-title').textContent().catch(() => null), 'Decide'), 'Decide')
  const autoLine = () => inspector.locator('.wf-decide-auto').textContent().catch(() => null)
  check('with no key, Auto uses the agent', await until(autoLine, 'Auto uses: Claude (Jev unavailable)'), 'Auto uses: Claude (Jev unavailable)')
  await inspector.getByLabel('Question', { exact: true }).fill('Is this branch a bug fix or a feature?')
  check('the question autosaves', await until(async () => (await stepConfig('decide1'))?.question ?? null, 'Is this branch a bug fix or a feature?'), 'Is this branch a bug fix or a feature?')
  const key1 = inspector.getByLabel('Option 1 key', { exact: true })
  await key1.fill('Bug!')
  check('a key that breaks the rules says why, and is not saved', await until(() => inspector.locator('.wf-decide-option-key .error-text').first().textContent().catch(() => null), 'Use a–z, 0–9 and _, starting with a letter (at most 30)'), 'Use a–z, 0–9 and _, starting with a letter (at most 30)')
  await key1.fill('bug')
  await key1.press('Enter')
  const key2 = inspector.getByLabel('Option 2 key', { exact: true })
  await key2.fill('feature')
  await key2.press('Tab')
  check('the option keys are saved', await until(async () => ((await stepConfig('decide1'))?.options ?? []).map((o) => o.key), ['bug', 'feature']), ['bug', 'feature'])
  // Descriptions the question doesn't contain: only the options put them in what the agent is asked
  await inspector.getByLabel('Option 1 description', { exact: true }).fill('Fixes something broken')
  await inspector.getByLabel('Option 2 description', { exact: true }).fill('Adds something new')
  check('the option descriptions are saved', await until(async () => ((await stepConfig('decide1'))?.options ?? []).map((o) => o.description), ['Fixes something broken', 'Adds something new']), ['Fixes something broken', 'Adds something new'])
  check('the card has a port per option, and low_confidence', await until(() => card('decide1').locator('.wf-node-port span').allTextContents(), ['bug', 'feature', 'low_confidence']), ['bug', 'feature', 'low_confidence'])
  await inspector.getByRole('checkbox', { name: /^worktree\.branch/ }).check()
  check('a State checkbox saves its path', await until(async () => (await stepConfig('decide1'))?.state ?? null, ['worktree.branch']), ['worktree.branch'])

  // Two Set tag steps, one per answer, both on to End
  await panel.locator('.wf-palette-item[data-kind="action.setTag"]').click()
  check('a first Set tag', await until(() => card('tag1').count(), 1), 1)
  await until(inspected, 'tag1')
  await inspector.getByLabel('Tag').selectOption('In Review')
  await inspector.getByLabel('next goes to').selectOption('end')
  await panel.locator('.wf-palette-item[data-kind="action.setTag"]').click()
  check('a second Set tag', await until(() => card('tag2').count(), 1), 1)
  await until(inspected, 'tag2')
  await inspector.getByLabel('Tag').selectOption('In Progress')
  await inspector.getByLabel('next goes to').selectOption('end')

  // Wired in the inspectors: trigger → Decide; bug → tag1, feature → tag2; low_confidence left unconnected
  await selectCard('trigger')
  await inspector.getByLabel('next goes to').selectOption('decide1')
  // Wait for that save on its own: the Decide is reachable now, its options unconnected (an error), so the
  // server stores the new workflow (which starts on) off. Wired on at once, the autosave could send this
  // with the options' connections in one save that never had a problem, and the workflow would stay on.
  check(
    'trigger → an unconnected Decide is saved with its problems, and the workflow is off',
    await until(async () => [await edgeTo('trigger-next'), (await stored())?.enabled ?? null], ['decide1', false]),
    ['decide1', false]
  )
  await selectCard('decide1')
  await inspector.getByLabel('bug goes to').selectOption('tag1')
  await inspector.getByLabel('feature goes to').selectOption('tag2')
  check(
    'the graph is wired as built',
    await until(async () => [await edgeTo('trigger-next'), await edgeTo('decide1-bug'), await edgeTo('decide1-feature'), await edgeTo('tag1-next'), await edgeTo('tag2-next')], ['decide1', 'tag1', 'tag2', 'end', 'end']),
    ['decide1', 'tag1', 'tag2', 'end', 'end']
  )
  check('an unconnected low_confidence is no problem: the strip is clear', await until(() => panel.locator('.wf-strip.ok').count(), 1), 1)

  // Renaming a connected option's key moves its connection, then back
  await key1.fill('fix')
  await key1.press('Enter')
  check('a rename moves the connection with the key', await until(async () => [await edgeTo('decide1-fix'), await edgeTo('decide1-bug')], ['tag1', null]), ['tag1', null])
  const key1Again = inspector.getByLabel('Option 1 key', { exact: true })
  await key1Again.fill('bug')
  await key1Again.press('Enter')
  check('…and back', await until(() => edgeTo('decide1-bug'), 'tag1'), 'tag1')

  // A TypeSafe key, set elsewhere: Auto follows at once
  await sdk.request('typesafe.setKey', { apiKey: 'test-key' })
  check('with a key, Auto uses Jev', await until(autoLine, 'Auto uses: Jev'), 'Auto uses: Jev')

  // ---- 5. Run 1: Jev answers bug -----------------------------------------------------------------------------

  await panel.locator('.wf-strip button:has-text("Turn it on")').click()
  check('Turn it on enables it', await until(async () => (await stored())?.enabled ?? null, true), true)
  const runIt = async () => {
    await panel.locator('.automation-actions button:has-text("Run…")').click()
    const dialog = win.locator('.workflow-run-dialog')
    await until(() => dialog.isVisible(), true)
    await dialog.locator('.workflow-run-footer button[type="submit"]').click()
  }
  await runIt()
  const graph = panel.locator('.wf-run-graph')
  check('the run view shows its graph', await until(() => graph.isVisible(), true), true)
  const result = () => graph.locator('.wf-node[data-step="decide1"] .wf-node-result').textContent().catch(() => null)
  check("the Decide card shows Jev's answer and confidence", await until(result, 'bug · 0.82', 30_000), 'bug · 0.82')
  check('the run succeeded', await until(() => panel.locator('.workflow-run-head strong').textContent().catch(() => null), 'Succeeded'), 'Succeeded')
  check('it went the bug way: trigger, Decide, tag1, End', await until(() => graph.locator('.wf-node.status-succeeded').count(), 4), 4)
  check('…not by tag2', await graph.locator('.wf-node[data-step="tag2"].status-succeeded').count(), 0)
  const record = panel.locator('.workflow-run-step[data-node="decide1"]')
  check('the record says Jev answered', await until(() => record.locator('.wf-decision-provider').textContent().catch(() => null), 'Answered by Jev'), 'Answered by Jev')
  check('…with a bar per option, the answer first', await until(() => record.locator('.wf-decision-bars li code').allTextContents(), ['bug', 'feature']), ['bug', 'feature'])
  check('…each with its percent, the taken way marked', await record.locator('.wf-decision-bars li .wf-decision-percent').allTextContents(), ['82% · taken', '18%'])
  check('…and the token usage', await record.locator('.wf-decision-usage').textContent().catch(() => null), '120 tokens in, 3 out')
  const asked = jevRequests.filter((r) => r.url === '/v1/systemone')
  check('Jev was asked once, with the key', [asked.length, asked[0]?.auth], [1, 'Bearer test-key'])
  check('…a choice with the options and their descriptions as criteria', [asked[0]?.body?.model, asked[0]?.body?.questions?.decision?.type, asked[0]?.body?.questions?.decision?.criteria ?? null], ['jev-latest', 'choice', { bug: 'Fixes something broken', feature: 'Adds something new' }])
  check('…and the checked state', asked[0]?.body?.state?.['worktree.branch'] ?? null, 'main')
  check("the run set the bug way's tag", await until(async () => (await project()).repositories[0].branchData?.main?.tag ?? null, 'In Review'), 'In Review')

  // ---- 6. No key: run 2, the agent answers feature -------------------------------------------------------------

  await sdk.request('typesafe.clearKey', {})
  await panel.locator('.settings-tab:text-is("Editor")').click()
  await selectCard('decide1')
  check('the key cleared: Auto goes back to the agent', await until(autoLine, 'Auto uses: Claude (Jev unavailable)'), 'Auto uses: Claude (Jev unavailable)')
  await runIt()
  check("the Decide card shows the agent's answer", await until(result, 'feature · 0.90', 30_000), 'feature · 0.90')
  check('the second run succeeded', await until(() => panel.locator('.workflow-run-head strong').textContent().catch(() => null), 'Succeeded'), 'Succeeded')
  check('…by tag2', await until(() => graph.locator('.wf-node[data-step="tag2"].status-succeeded').count(), 1), 1)
  check('…not by tag1', await graph.locator('.wf-node[data-step="tag1"].status-succeeded').count(), 0)
  check('the record says Claude answered, with its reason, and no bars', [
    await until(() => record.locator('.wf-decision-provider').textContent().catch(() => null), 'Answered by Claude'),
    await record.locator('.wf-decision-reason').textContent().catch(() => null),
    await record.locator('.wf-decision-bars').count()
  ], ['Answered by Claude', '“sandbox”', 0])
  check('Jev was not asked again', jevRequests.filter((r) => r.url === '/v1/systemone').length, 1)
  const args = existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8') : ''
  check('the agent was called once, as a one-off -p call', args.split('\n').filter((l) => / -p | -p$|^-p /.test(` ${l} `)).length, 1)
  const prompt = existsSync(agentPrompts) ? readFileSync(agentPrompts, 'utf8') : ''
  check('…with the question and each option, key and description, on stdin', [prompt.includes('Is this branch a bug fix or a feature?'), prompt.includes('- bug: Fixes something broken'), prompt.includes('- feature: Adds something new')], [true, true, true])
  check("the run set the feature way's tag", await until(async () => (await project()).repositories[0].branchData?.main?.tag ?? null, 'In Progress'), 'In Progress')

  check('no page errors', pageErrors, [])
  check('no error dialogs', (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error'), [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
} finally {
  clearTimeout(watchdog)
  await finish()
}
