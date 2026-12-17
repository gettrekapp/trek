// scripts/server-preview-smoke.mjs — the preview plugin (hosted previews P2) on a plain trek-server,
// through the SDK and the server's MCP endpoint, against the in-memory trek-cloud of
// scripts/previewFakeCloud.mjs on loopback. Server only: no app, no Electron, no real network.
//
// Run: npm run smoke:server-preview   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own temp HOME and data dir. Checks: preview is off by
// default; on, the account is set and read back without the key, test reaches the fake cloud; a
// deploy without a service is refused; services lists the compose file's service; deploy sends the
// repo + branch env and a snapshot with an uncommitted file; status and log follow the build; the MCP
// tools are listed, get_preview reads state, URL and log tail, deploy_preview redeploys the same
// environment; a second deploy while one builds is refused (the cloud's BUSY); delete works after;
// removing the worktree offers deleting the environment, ticked, and does; no answer carried the key.
//
// Prints SERVER PREVIEW SMOKE PASS (n checks) or SERVER PREVIEW SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { realPath } from '../src/host/pathContainment.ts'
import { homeEnv } from './smokeShell.mjs'
import { killIfOurs } from './smokeTeardown.mjs'
import { writeFakeAgent, lingeringAgent, isFakeAgentCommand } from './fakeAgent.mjs'
import { startFakeCloud } from './previewFakeCloud.mjs'

const WATCHDOG_MS = 90_000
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
/** Every answer's JSON (and every error's message), to check none carried the key */
const seenAnswers = []
/** A request's error as { code, message, reason? }, or null when it answered */
const rejection = (p) =>
  p.then(
    () => null,
    (e) => {
      const message = String(e?.message ?? e)
      seenAnswers.push(message)
      return { code: e?.code ?? null, message, ...(e?.details?.reason ? { reason: e.details.reason } : {}) }
    }
  )

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const token = randomBytes(16).toString('base64url')
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-preview-smoke-')))
const serverHome = join(work, 'server-home')
const data = join(work, 'data')
for (const dir of [serverHome, data]) mkdirSync(dir, { recursive: true })

const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
writeFileSync(join(repo, '.gitignore'), '.trek/\n')
writeFileSync(join(repo, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n    ports:\n      - "8080:80"\n')
git('-C', repo, 'add', '.')
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '-m', 'init')

// The server's agent, for one session in the main checkout: its launch writes the project's MCP config. It lingers.
const agentPids = join(work, 'agent-pids')
const fakeAgent = writeFakeAgent(work, 'fake-agent', lingeringAgent({ pidFile: agentPids, print: ["'FAKE_AGENT'"] }))
const configPath = join(work, 'config.json')
writeFileSync(configPath, JSON.stringify({ tokenHash, repos: [{ id: 'app', name: 'app', path: repo }], llm: { providers: { claude: { command: fakeAgent } } } }))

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
let sdk = null
/** Awaited by finish() before the temp dir goes (the fake cloud's close) */
const cleanups = []

let exitCode = 1
let finished = false
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  sdk?.close()
  // Only the daemon this script started
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill()
    await Promise.race([new Promise((r) => daemon.once('exit', r)), sleep(5000).then(() => daemon.kill('SIGKILL'))])
  }
  for (const c of cleanups) await Promise.resolve().then(c).catch(() => {})
  // Only the fake agents this run started (their pids, checked against their command line)
  const pids = existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').map(Number) : []
  for (const pid of pids) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER PREVIEW SMOKE PASS (${checks.length} checks)` : `SERVER PREVIEW SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
  // ---- 1. The server (gh stubbed as signed out), a project, a branch worktree ------------------------

  const port = await freePort()
  await new Promise((resolve, reject) => {
    const d = spawn(process.execPath, ['dist/trek-server.cjs', 'start', '--config', configPath, '--port', String(port), '--data-dir', data], {
      cwd: join(root, 'server'),
      env: { ...process.env, ...homeEnv(serverHome), XDG_STATE_HOME: join(serverHome, '.local', 'state'), SHELL: '/bin/sh' },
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
  const conn = await connect(url, 'server-preview-smoke')
  sdk = conn
  // Every answer is kept, to check none carried the key (section 7)
  const request = async (method, params) => {
    const answer = await conn.request(method, params)
    seenAnswers.push(JSON.stringify(answer ?? null))
    return answer
  }
  const { projectId } = await request('project.create', { name: 'preview', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await request('sub.subscribe', { topic })
    await request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  const featureRow = async () => (await project()).repositories[0].worktrees.find((w) => w.branch === 'feature-x') ?? null
  check('the feature-x worktree is listed', Boolean(await until(async () => Boolean(await featureRow()), true)), true)
  const { id: worktreeId, path: worktreePath } = await featureRow()

  // ---- 2. The fake cloud; the plugin off by default, then on with an account and settings ----------

  const cloud = await startFakeCloud()
  cleanups.push(() => cloud.close())
  const off = await rejection(request('preview.deploy', { projectId, worktreeId }))
  check('preview is off by default: deploy is refused', off !== null && /turned off/i.test(off.message), true)
  await request('project.updateSettings', { projectId, settings: { plugins: { preview: { enabled: true } } } })
  check('no account yet', await request('preview.account', { projectId }), { configured: false, url: 'https://trek-cloud-api.fly.dev' })
  check('setAccount', await request('preview.setAccount', { projectId, url: cloud.url, key: cloud.key }), { ok: true })
  check('account: configured, never the key', await request('preview.account', { projectId }), { configured: true, url: cloud.url })
  check('test reaches the fake cloud', await request('preview.test', { projectId }), { ok: true, environments: 0 })
  const notConfigured = await rejection(request('preview.deploy', { projectId, worktreeId }))
  check('deploy without a service is refused, not-configured', [notConfigured?.code, notConfigured?.reason, /service/i.test(notConfigured?.message ?? '')], ['BAD_REQUEST', 'not-configured', true])
  check('…and reached no cloud', cloud.envs.size, 0)
  check('services lists web and its port', await request('preview.services', { projectId, worktreeId }), { composeFiles: ['docker-compose.yml'], services: [{ name: 'web', ports: [80] }] })
  await request('repo.setPluginSettings', { projectId, repoId, pluginId: 'preview', values: { service: 'web', port: 80, env: 'GREETING=hello $world' } })
  await request('branch.setPluginSettings', { projectId, repoId, branch: 'feature-x', pluginId: 'preview', values: { env: 'BRANCH_ONLY=1' } })

  // ---- 3. Deploy, status, log ----------------------------------------------------------------------

  writeFileSync(join(worktreePath, 'wip.txt'), 'not committed\n')
  const dep = await request('preview.deploy', { projectId, worktreeId })
  check('deploy answers the url (the label is the branch)', [dep.url, typeof dep.deployId], ['https://feature-x-abcdef.preview.test', 'string'])
  check('one environment in the cloud', cloud.envs.size, 1)
  const envId = [...cloud.envs.keys()][0]
  const sent = cloud.envs.get(envId).deploys[0].request
  check('the cloud got the request', [sent.service, sent.port, sent.composeFiles, sent.env], ['web', 80, ['docker-compose.yml'], { GREETING: 'hello $world', BRANCH_ONLY: '1' }])
  const names = cloud.snapshotNames(envId)
  check('the snapshot has the uncommitted file and the compose file', ['wip.txt', 'docker-compose.yml'].map((n) => names.includes(n)), [true, true])
  check('status building', (await request('preview.status', { projectId, worktreeId })).state, 'building')
  cloud.finish(envId, 'live', { lines: ['built', 'live'] })
  const live = await request('preview.status', { projectId, worktreeId })
  check('status live', [live.state, live.url], ['live', 'https://feature-x-abcdef.preview.test'])
  const log = await request('preview.log', { projectId, worktreeId })
  check('log', [log.deployId, log.lines.map((l) => l.text), log.done], [dep.deployId, ['built', 'live'], true])

  // ---- 4. MCP tools ----------------------------------------------------------------------------------

  // A session in the main checkout (not feature-x, which is removed later): its launch writes the project's MCP config.
  const mainId = (await project()).repositories[0].worktrees.find((w) => w.isMain).id
  await request('session.start', { projectId, worktreeId: mainId, cols: 120, rows: 30 })
  const mcpFile = join(data, 'mcp', `${projectId}.json`)
  const mcp = (await until(() => existsSync(mcpFile), true)) && JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers['trek-dev']
  let rpcId = 1
  const rpc = async (method, params) => {
    const res = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', ...mcp.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }) })
    const text = await res.text()
    seenAnswers.push(text)
    return JSON.parse(text)
  }
  const tool = async (name, args) => {
    const body = await rpc('tools/call', { name, arguments: args })
    if (body.error) return { isError: true, value: body.error.message }
    const text = body.result?.content?.[0]?.text ?? ''
    try {
      return { isError: body.result?.isError === true, value: JSON.parse(text) }
    } catch {
      return { isError: body.result?.isError === true, value: text }
    }
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } })
  const tools = (await rpc('tools/list', {})).result.tools.map((x) => x.name)
  check('the MCP tools are listed', ['deploy_preview', 'get_preview', 'delete_preview'].map((n) => tools.includes(n)), [true, true, true])
  const got = await tool('get_preview', { worktree: 'feature-x' })
  check('get_preview', [got.isError, got.value], [false, { state: 'live', url: 'https://feature-x-abcdef.preview.test', logTail: ['built', 'live'] }])
  const redeploy = await tool('deploy_preview', { worktree: 'feature-x' })
  check('deploy_preview redeploys the same environment', [redeploy.isError, cloud.envs.size, redeploy.value?.url, typeof redeploy.value?.deployId], [false, 1, 'https://feature-x-abcdef.preview.test', 'string'])
  check('…a second deploy in the cloud', cloud.envs.get(envId).deploys.length, 2)

  // ---- 5. A deploy while one builds is refused; delete after it ends ---------------------------------

  check('status building again', (await request('preview.status', { projectId, worktreeId })).state, 'building')
  const busy = await rejection(request('preview.deploy', { projectId, worktreeId }))
  check('a second deploy while one builds is refused (the cloud is BUSY)', [busy?.code, busy?.reason], ['CONFLICT', 'busy'])
  check('…and started no deploy', cloud.envs.get(envId).deploys.length, 2)
  const busyTool = await tool('deploy_preview', { worktree: 'feature-x' })
  check('deploy_preview is refused too', [busyTool.isError, /already running/.test(String(busyTool.value))], [true, true])
  cloud.finish(envId, 'live', { lines: ['rebuilt'] })
  check('get_preview: live, the new log', (await tool('get_preview', { worktree: 'feature-x' })).value?.logTail, ['rebuilt'])
  check('preview.delete after the build', await request('preview.delete', { projectId, worktreeId }), null)
  check('…deleted the cloud environment', cloud.envs.size, 0)
  check('status: none', await request('preview.status', { projectId, worktreeId }), { state: 'none' })
  check('get_preview: none', (await tool('get_preview', { worktree: 'feature-x' })).value, { state: 'none', logTail: [] })
  check('a removal now offers nothing of preview', (await request('worktree.teardownPlan', { projectId, worktreeId, op: 'remove' })).items.filter((i) => /preview environment/.test(i.label)), [])

  // A fresh environment for the teardown
  const dep2 = await request('preview.deploy', { projectId, worktreeId })
  check('deploy again makes a new environment', [cloud.envs.size, dep2.url], [1, 'https://feature-x-abcdef.preview.test'])
  const envId2 = [...cloud.envs.keys()][0]
  check('…a new id', envId2 !== envId, true)
  cloud.finish(envId2, 'live')

  // ---- 6. Teardown with the worktree ------------------------------------------------------------------

  const plan = await request('worktree.teardownPlan', { projectId, worktreeId, op: 'remove' })
  const item = plan.items.find((i) => i.id.endsWith('delete') && /preview environment/.test(i.label))
  check('the removal offers deleting the preview environment, ticked', [item?.label, item?.checked], ['Delete the preview environment feature-x-abcdef.preview.test', true])
  check('a promote offers nothing of preview', (await request('worktree.teardownPlan', { projectId, worktreeId, op: 'promote' })).items.filter((i) => /preview environment/.test(i.label)), [])
  const dirty = await rejection(request('worktree.remove', { projectId, worktreeId, teardown: [item.id] }))
  check('with the untracked file, the removal is refused and nothing torn down', [dirty?.code, dirty?.reason, cloud.envs.size], ['GIT_ERROR', 'dirty', 1])
  rmSync(join(worktreePath, 'wip.txt'))
  const removed = await request('worktree.remove', { projectId, worktreeId, teardown: [item.id] })
  check('removing the worktree tore the environment down', removed.tornDown, ['Delete the preview environment feature-x-abcdef.preview.test'])
  check('…deleted in the cloud', cloud.envs.size, 0)
  check('the row is gone', await featureRow(), null)

  // ---- 7. The key never left the server --------------------------------------------------------------

  check('no answer carried the key', [seenAnswers.length > 20, seenAnswers.every((a) => !a.includes(cloud.key))], [true, true])

  exitCode = checks.every(Boolean) ? 0 : 1
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
