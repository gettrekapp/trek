// scripts/server-learn-smoke.mjs — Learn From (the learn plugin) on a plain trek-server, through the SDK
// and the server's MCP endpoint. Server only: no app, no Electron.
//
// Run: npm run smoke:server-learn   (builds the app and the server, then runs this script)
//
// A plain `trek-server start` runs with its own temp HOME (its user's ~/.claude, where the fixture
// transcript goes; CLAUDE_CONFIG_DIR is cleared so nothing else is read) and a fake agent. No real
// Claude, gh or network. Checks: learn is off by default; on, learn.start digests a worktree session's
// Claude transcript and starts a Global session "Learn: <branch>"; save_knowledge refuses a session
// that is not the Learn one; the Learn session saves a decision and a convention, search_knowledge
// finds them, finish_learning counts them and the pass's digests go; a second start has nothing new;
// learn.list/save/delete; Suggest improvements reads the same session (its own record), its session saves five
// suggestions (a workflow saved off at once), finish counts them, Accept adds the quick button, the automation (off),
// the session type and the task; dismiss/restore; the plugin off takes its tools away.
//
// Prints SERVER LEARN SMOKE PASS (n checks) or SERVER LEARN SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { killIfOurs } from './smokeTeardown.mjs'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'
import { homeEnv } from './smokeShell.mjs'
import { writeFakeAgent, lingeringAgent, isFakeAgentCommand } from './fakeAgent.mjs'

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
/** A request's error message, or null when it answered */
const rejection = (p) => p.then(() => null, (e) => String(e?.message ?? e))

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const token = randomBytes(16).toString('base64url')
const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex')
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-server-learn-smoke-')))
const serverHome = join(work, 'server-home')
const data = join(work, 'data')
for (const dir of [serverHome, data]) mkdirSync(dir, { recursive: true })

const repo = join(serverHome, 'repos', 'app')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
git('init', '-q', '-b', 'main', repo)
writeFileSync(join(repo, '.gitignore'), '.trek/\n')
git('-C', repo, 'add', '.')
git('-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '-m', 'init')

// The server's agent (both the worktree session and the Learn session): it lingers.
const agentPids = join(work, 'agent-pids')
// Each launch appends its argv (JSON, a line) to agent-args: the Learn session's --add-dir folders are checked.
const agentArgs = join(work, 'agent-args')
const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  `${lingeringAgent({ pidFile: agentPids, print: ["'FAKE_AGENT'"] })}\nappendFileSync(${JSON.stringify(agentArgs)}, JSON.stringify(process.argv.slice(2)) + '\\n')`
)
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

let exitCode = 1
let finished = false
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  sdk?.close()
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill()
    await Promise.race([new Promise((r) => daemon.once('exit', r)), sleep(5000).then(() => daemon.kill('SIGKILL'))])
  }
  const pids = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').map(Number) : [])
  for (const pid of pids(agentPids)) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `SERVER LEARN SMOKE PASS (${checks.length} checks)` : `SERVER LEARN SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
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
      env: {
        ...process.env,
        ...homeEnv(serverHome),
        // Claude's transcripts are looked for under $CLAUDE_CONFIG_DIR first: empty is unset, so only the temp HOME's ~/.claude
        CLAUDE_CONFIG_DIR: '',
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
  sdk = await connect(url, 'server-learn-smoke')
  const { projectId } = await sdk.request('project.create', { name: 'learn', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  const featureRow = async () => (await project()).repositories[0].worktrees.find((w) => w.branch === 'feature-x') ?? null
  check('the feature-x worktree is listed', Boolean(await until(async () => Boolean(await featureRow()), true)), true)
  const { id: worktreeId, path: worktreePath } = await featureRow()

  // ---- 2. Off by default, then on for the project --------------------------------------------------

  const offList = await rejection(sdk.request('learn.list', { projectId }))
  check('learn is off by default: learn.list is refused', offList !== null && /off/i.test(offList), true)
  await sdk.request('project.updateSettings', { projectId, settings: { plugins: { learn: { enabled: true } } } })
  check('on: learn.list answers, empty', (await sdk.request('learn.list', { projectId })).entries, [])

  // ---- 3. A worktree session and its Claude transcript ---------------------------------------------

  const started = await sdk.request('session.start', { projectId, worktreeId, cols: 120, rows: 30 })
  const transcriptDir = join(serverHome, '.claude', 'projects', realpathSync(worktreePath).replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(transcriptDir, { recursive: true })
  writeFileSync(
    join(transcriptDir, `${started.sessionId}.jsonl`),
    [
      { type: 'user', message: { role: 'user', content: 'Use sqlite, not postgres: one binary.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Switching to sqlite.' }] } }
    ].map((l) => JSON.stringify(l)).join('\n') + '\n'
  )

  // ---- 4. Learn From ----------------------------------------------------------------------------------

  const r = await sdk.request('learn.start', { projectId, worktreeId })
  check('learn.start starts a pass over the one session', [r.started, r.sessions, r.skipped], [true, 1, []])
  check('learn.status lists the pass', (await sdk.request('learn.status', { projectId })).running, [{ worktreeId, terminalId: r.terminalId, mode: 'learn' }])
  const learnSession = await until(async () => (await project()).globalSessions.find((s) => s.id === r.terminalId)?.title ?? null, 'Learn: feature-x')
  check('the Learn session is a Global session titled "Learn: feature-x"', learnSession, 'Learn: feature-x')
  const projectDigests = join(data, 'plugins', 'learn', 'digests', projectId)
  const passDirs = existsSync(projectDigests) ? readdirSync(projectDigests) : []
  check("the pass's digests folder holds the session's digest", passDirs.length === 1 ? readdirSync(join(projectDigests, passDirs[0])) : passDirs, [`${started.sessionId}.md`])
  const digest = passDirs.length === 1 ? readFileSync(join(projectDigests, passDirs[0], `${started.sessionId}.md`), 'utf8') : ''
  check("the digest has the user's words and the agent's", [digest.includes('Use sqlite, not postgres'), digest.includes('Switching to sqlite.')], [true, true])
  // The Learn session may read its pass's digest folder and the worktree (I1): its launch's --add-dir folders
  const passDir = passDirs.length === 1 ? join(projectDigests, passDirs[0]) : null
  const addDirsOf = (argv) => argv.flatMap((a, i) => (argv[i - 1] === '--add-dir' ? [a] : []))
  const learnLaunch = await until(async () => {
    const lines = existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    return lines.some((argv) => passDir !== null && addDirsOf(argv).includes(passDir))
  }, true)
  check("the Learn session's launch has its digest folder as an --add-dir", learnLaunch, true)
  const learnArgv = existsSync(agentArgs) ? readFileSync(agentArgs, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((argv) => addDirsOf(argv).includes(passDir)) : null
  check("…and the worktree, and nothing else of the plugin's data", learnArgv ? addDirsOf(learnArgv).filter((d) => d !== passDir) : null, [worktreePath])
  check('a second start while the pass runs is refused', /already running/.test((await rejection(sdk.request('learn.start', { projectId, worktreeId }))) ?? ''), true)

  // ---- 5. The MCP tools ------------------------------------------------------------------------------

  const mcpFile = join(data, 'mcp', `${projectId}.json`)
  const mcp = (await until(() => existsSync(mcpFile), true)) && JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers['trek-dev']
  let rpcId = 1
  const rpc = async (method, params) => {
    const res = await fetch(mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', ...mcp.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }) })
    return res.json()
  }
  const tool = async (name, args) => {
    const body = await rpc('tools/call', { name, arguments: args })
    // A tool the project doesn't list (a plugin off there) is a JSON-RPC error, not an isError result.
    if (body.error) return { isError: true, value: body.error.message }
    const text = body.result?.content?.[0]?.text ?? ''
    try {
      return { isError: body.result?.isError === true, value: JSON.parse(text) }
    } catch {
      return { isError: body.result?.isError === true, value: text }
    }
  }
  const toolNames = async () => (await rpc('tools/list', {})).result.tools.map((t) => t.name)
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } })
  const LEARN_TOOLS = ['search_knowledge', 'get_knowledge', 'save_knowledge', 'finish_learning']
  const names = await toolNames()
  check('tools/list has the four knowledge tools', LEARN_TOOLS.map((n) => names.includes(n)), [true, true, true, true])

  const decisionInput = { kind: 'decision', title: 'Use sqlite', body: 'Context: storage. Choice: sqlite. Why: one binary. Rejected: postgres.', tags: ['db'], paths: ['src/db.ts'] }
  const refused = await tool('save_knowledge', { terminalId: started.sessionId, ...decisionInput })
  check('save_knowledge from a session that is not the Learn one is refused', [refused.isError, /Learn session/.test(String(refused.value))], [true, true])
  const decision = await tool('save_knowledge', { terminalId: r.terminalId, ...decisionInput })
  check('the Learn session saves the decision', [decision.isError, decision.value?.created], [false, true])
  const convention = await tool('save_knowledge', { terminalId: r.terminalId, kind: 'convention', title: 'No docker in tests', body: 'Tests use fakes, never docker.', tags: ['tests'] })
  check('…and the convention', [convention.isError, convention.value?.created], [false, true])
  const decisionId = decision.value?.id
  const conventionId = convention.value?.id

  const byQuery = await tool('search_knowledge', { query: 'sqlite' })
  const hits = (v) => (Array.isArray(v) ? v : (v?.results ?? v?.entries ?? []))
  check('search_knowledge "sqlite" ranks the decision first', [byQuery.isError, hits(byQuery.value)[0]?.id], [false, decisionId])
  const byPath = await tool('search_knowledge', { query: '', paths: ['src'] })
  check('search_knowledge by path src finds the decision', hits(byPath.value).some((h) => h.id === decisionId), true)
  const got = await tool('get_knowledge', { id: decisionId })
  check('get_knowledge has the full entry', [got.value?.title, got.value?.paths, got.value?.sources?.[0]?.sessionId], ['Use sqlite', ['src/db.ts'], started.sessionId])

  const notLearnFinish = await tool('finish_learning', { terminalId: started.sessionId, summary: 'x' })
  check('finish_learning from another session is refused', [notLearnFinish.isError, /Learn session/.test(String(notLearnFinish.value))], [true, true])
  const done = await tool('finish_learning', { terminalId: r.terminalId, summary: 'One decision, one convention.' })
  check('finish_learning counts the pass', done.value, { decisions: 1, conventions: 1, sessions: 1 })

  // ---- 6. After the pass ---------------------------------------------------------------------------

  check('learn.status: nothing running', (await sdk.request('learn.status', { projectId })).running, [])
  check("the pass's digests folder is gone", passDirs.length === 1 && existsSync(join(projectDigests, passDirs[0])), false)
  check('the store is on disk', existsSync(join(data, 'plugins', 'learn', 'knowledge.json')), true)
  const again = await sdk.request('learn.start', { projectId, worktreeId })
  check('learn.start again: nothing new', [again.started, again.reason], [false, 'nothing-new'])

  // ---- 7. The Settings view's list, save and delete ----------------------------------------------------

  const listed = (await sdk.request('learn.list', { projectId })).entries
  check('learn.list has both entries', listed.map((e) => e.id).sort(), [decisionId, conventionId].sort())
  const conv = listed.find((e) => e.id === conventionId)
  await sdk.request('learn.save', { projectId, entry: { ...conv, title: 'No docker in any test' } })
  check('learn.save edits the title', (await sdk.request('learn.get', { projectId, id: conventionId })).title, 'No docker in any test')
  check('learn.list kind convention', (await sdk.request('learn.list', { projectId, kind: 'convention' })).entries.map((e) => e.id), [conventionId])
  await sdk.request('learn.delete', { projectId, id: conventionId })
  check('learn.delete removes it', (await sdk.request('learn.list', { projectId })).entries.map((e) => e.id), [decisionId])

  // ---- 7b. Suggest improvements ------------------------------------------------------------------------

  const s = await sdk.request('learn.suggest', { projectId, worktreeId })
  check('learn.suggest reads the session Learn From read (each mode reads it once)', [s.started, s.sessions], [true, 1])
  check('learn.status lists the suggest pass', (await sdk.request('learn.status', { projectId })).running, [{ worktreeId, terminalId: s.terminalId, mode: 'suggest' }])
  check('the suggestion session is titled "Suggest: feature-x"', await until(async () => (await project()).globalSessions.find((g) => g.id === s.terminalId)?.title ?? null, 'Suggest: feature-x'), 'Suggest: feature-x')
  const SUGGEST_TOOLS = ['list_suggestions', 'suggest_improvement', 'finish_suggesting']
  const names2 = await toolNames()
  check('tools/list has the suggestion tools', SUGGEST_TOOLS.map((n) => names2.includes(n)), [true, true, true])
  const notSuggest = await tool('suggest_improvement', { terminalId: started.sessionId, target: 'task', title: 'x', why: 'y', draft: { title: 'x' } })
  check('suggest_improvement from another session is refused', [notSuggest.isError, /suggestion session/.test(String(notSuggest.value))], [true, true])
  // Evidence cites one of the pass's own sessions: the worktree session (its digest is <sessionId>.md)
  const ev = [{ sessionId: started.sessionId, title: 'Claude', excerpt: 'Use sqlite' }]
  const add = (target, title, draft) => tool('suggest_improvement', { terminalId: s.terminalId, target, title, why: 'Seen twice.', evidence: ev, draft })
  const qb = await add('quick-button', 'Run the tests', { list: 'worktree', label: 'Test', text: 'Run npm test and fix failures' })
  const au = await add('automation', 'Morning PR check', { name: 'PR check', prompt: 'Check open PRs', cron: '0 9 * * 1-5', timezone: 'UTC' })
  const st = await add('session-type', 'Reviewer', { name: 'Reviewer', systemPrompt: 'You review diffs.' })
  const tk = await add('task', 'Write the migration guide', { title: 'Write the migration guide', details: 'Put off in a session.' })
  const wf = await add('workflow', 'Review then fix', { name: 'Review then fix', nodes: [{ id: 'start', kind: 'trigger.manual', config: {} }], edges: [] })
  check('four drafts are stored open', [qb, au, st, tk].map((x) => [x.isError, x.value?.status]), [[false, 'open'], [false, 'open'], [false, 'open'], [false, 'open']])
  check('the workflow suggestion is accepted at once', [wf.isError, wf.value?.status, typeof wf.value?.workflowId], [false, 'accepted', 'string'])
  const storedWf = (await project()).workflows?.find((w) => w.id === wf.value?.workflowId)
  check('…and the workflow is stored, off', [storedWf?.name, storedWf?.enabled], ['Review then fix', false])
  check('list_suggestions has all five', (await tool('list_suggestions', { terminalId: s.terminalId })).value?.length, 5)
  check('learn.status still lists the suggest pass while it runs', (await sdk.request('learn.status', { projectId })).running.map((p) => p.mode), ['suggest'])
  const fin = await tool('finish_suggesting', { terminalId: s.terminalId, summary: 'Five.' })
  check('finish_suggesting counts by target', fin.value, { 'quick-button': 1, automation: 1, 'session-type': 1, task: 1, workflow: 1, sessions: 1 })
  check('learn.status: the suggest pass is gone', (await sdk.request('learn.status', { projectId })).running, [])
  check('learn.suggest again: nothing new', [(await sdk.request('learn.suggest', { projectId, worktreeId })).reason], ['nothing-new'])

  check('learn.suggestions open: four', (await sdk.request('learn.suggestions', { projectId, status: 'open' })).suggestions.length, 4)
  await sdk.request('learn.dismiss', { projectId, id: tk.value.id })
  check('learn.dismiss: the task suggestion is dismissed', (await sdk.request('learn.suggestions', { projectId, status: 'dismissed' })).suggestions.map((x) => x.id), [tk.value.id])
  check('a dismissed one can not be accepted', /dismissed/.test((await rejection(sdk.request('learn.accept', { projectId, id: tk.value.id }))) ?? ''), true)
  await sdk.request('learn.restore', { projectId, id: tk.value.id })
  check('learn.restore: open again', (await sdk.request('learn.suggestions', { projectId, status: 'open' })).suggestions.length, 4)
  for (const x of [qb, au, st, tk]) await sdk.request('learn.accept', { projectId, id: x.value.id })
  const after = await project()
  check('Accept: the quick button is on the worktree bar', (after.settings.terminalButtons ?? []).some((b) => b.label === 'Test' && b.text === 'Run npm test and fix failures'), true)
  check('Accept: the automation is there, off', (after.automations ?? []).filter((a) => a.name === 'PR check').map((a) => [a.enabled, a.schedule.cron, a.schedule.tz]), [[false, '0 9 * * 1-5', 'UTC']])
  check('Accept: the session type is there', (after.settings.sessionTypes ?? []).some((t) => t.name === 'Reviewer' && t.systemPrompt === 'You review diffs.'), true)
  check('Accept: the task is there', (after.tasks ?? []).some((t) => t.title === 'Write the migration guide'), true)
  check('accepting again is refused', /accepted/.test((await rejection(sdk.request('learn.accept', { projectId, id: qb.value.id }))) ?? ''), true)
  check('learn.suggestions accepted: five', (await sdk.request('learn.suggestions', { projectId, status: 'accepted' })).suggestions.length, 5)
  check('suggestions.json is on disk', existsSync(join(data, 'plugins', 'learn', 'suggestions.json')), true)

  // ---- 8. The plugin off: its tools go ------------------------------------------------------------------

  await sdk.request('project.updateSettings', { projectId, settings: { plugins: { learn: { enabled: false } } } })
  check('off: tools/list lacks the knowledge and suggestion tools', await until(async () => {
    const n = await toolNames()
    return [...LEARN_TOOLS, ...SUGGEST_TOOLS].some((t) => n.includes(t))
  }, false), false)
  const offSearch = await tool('search_knowledge', { query: 'sqlite' })
  check('off: search_knowledge is refused as unknown', [offSearch.isError, offSearch.value], [true, 'Unknown tool: search_knowledge'])
  check('off: learn.list is refused again', /off/i.test((await rejection(sdk.request('learn.list', { projectId }))) ?? ''), true)

  exitCode = checks.every(Boolean) ? 0 : 1
} catch (err) {
  console.error(err)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  await finish()
}
