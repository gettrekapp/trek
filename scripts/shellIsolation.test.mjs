// scripts/shellIsolation.test.mjs — shell terminals are invisible to agents: with one open in a worktree and one in
// Global, no MCP tool (core or plugin) lists, reads, types into, closes or targets them, an MCP call that names one
// is not attributed to it, the activity feed says nothing about them, the project's history has no entry for them,
// a workflow's "Global tab by title" can't find one, and their env carries no TREK_* variable.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { MCP_TOOLS, createToolCaller } from '../server/src/mcp/tools.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { SessionManager } from '../server/src/sessions/manager.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { UiSelections } from '../server/src/ui/selections.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { createActivityFeed } from '../server/src/activity.ts'
import { isCoreMethod } from '../server/src/v2.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { NODE_HANDLERS } from '../server/src/workflows/nodes.ts'
import { projectTopic } from '../src/shared/model/topics.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { builtinAgents } from './agentsHarness.mjs'
import { removeDir } from './testPlatform.mjs'

const real = process.platform === 'win32' ? realpathSync.native : realpathSync

// Keep a user's global git config and hooks out of the real git these tests run.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

/** A call's outcome: 'ok', or its error code */
const codeOf = (p) => Promise.resolve().then(() => p).then(() => 'ok', (e) => e?.code ?? String(e))
/** A refusal that says there is no such session (or that the id is no target): never success */
const REFUSED = ['NOT_FOUND', 'BAD_REQUEST']

/** A fake pty: records writes, emits output, exits on demand (as in serverMcpTools.test.mjs). */
function fakeSpawner() {
  const spawned = []
  const spawner = (opts) => {
    const proc = {
      opts, written: [], killed: false, dataCb: () => {}, exitCb: () => {},
      onData(cb) { this.dataCb = cb }, onExit(cb) { this.exitCb = cb },
      write(d) { this.written.push(d) }, resize() {}, pause() {}, resume() {},
      kill() { this.killed = true; setImmediate(() => this.exitCb(129)) }
    }
    spawned.push(proc)
    return proc
  }
  return { spawned, spawner }
}

/** Every file's text under `dir` (the history store's files) */
function textsUnder(dir) {
  const out = []
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...textsUnder(path))
    else out.push(readFileSync(path, 'utf8'))
  }
  return out
}

const wfNode = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const wfEdge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** Run by hand, nothing else: runs with or without a worktree */
const HAND = { name: 'Tidy', nodes: [wfNode('t', 'trigger.manual', { allowNoWorktree: true }), wfNode('end', 'logic.end')], edges: [wfEdge('t', 'next', 'end')] }

/** The real SessionManager, plugin registry (built-ins, the shell plugin on) and MCP tool caller, with a worktree shell and a Global shell open */
async function shellSetup(t) {
  const dir = real(mkdtempSync(join(tmpdir(), 'trek-shell-iso-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  execFileSync('git', ['-C', a, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  const configPath = join(dir, 'config.json')
  const registered = { id: 'a', name: 'a', path: a }
  saveConfig(configPath, { repos: [registered] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const activity = createActivityFeed()
  const events = []
  t.after(activity.subscribe((e) => events.push(e)))
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  const { spawned, spawner } = fakeSpawner()
  let plugins
  const enabled = (projectId, pluginId) => plugins?.enabled(projectId, pluginId) ?? true
  const sessions = new SessionManager({
    projects, store, hub, spawner, activity, platform: 'linux',
    agents: builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled }),
    schedule: () => ({ cancel: () => {} }), discover: async () => undefined
  })
  t.after(() => { sessions.stopAll(); poller.stop(); store.close() })
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const projectId = projects.create('P', [{ registered, name: undefined }])
  await poller.refresh(a)
  plugins = createPluginRegistry({
    plugins: BUILTIN_SERVER_PLUGINS,
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub,
    projects,
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((x) => x.name),
    env: {},
    warn: () => {},
    activity,
    terminals: () => sessions
  })
  t.after(() => plugins.dispose())
  projects.apply(projectId, (d) => { d.settings.plugins = { ...(d.settings.plugins ?? {}), shell: { enabled: true } } })
  const historyDir = join(dir, 'history')
  const history = new HistoryStore(historyDir)
  const selections = new UiSelections(hub)
  const workflowRuns = new WorkflowRunStore(join(dir, 'workflow-runs'))
  let clock = 1_000_000
  const wfEnv = { now: () => (clock += 1000), call: async () => null, startSession: () => 's', sessionStatus: () => undefined, shell: async () => ({}) }
  const workflows = new WorkflowEngine({ projects, runs: workflowRuns, history, env: wfEnv })
  const call = createToolCaller({
    store, hub, projects, poller, sessions, plugins, history, selections, workflows, workflowRuns,
    pollMs: 5, graceMs: 10, readyTimeouts: { firstOutputMs: 200, settleMs: 200 }
  })(projectId)

  // The server's own env may carry TREK_* (a server started from a Trek session): a shell must not inherit any.
  const planted = { TREK_TERMINAL_ID: 'planted-terminal', TREK_PROJECT_ID: 'planted-project', TREK_WORKTREE_ID: 'planted-worktree', TREK_MCP_TOKEN: 'planted-token' }
  const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]))
  Object.assign(process.env, planted)
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

  const shell = (method, params) => plugins.handler(`shell.${method}`)({ projectId, ...params }, 'c1')
  const worktreeId = projects.require(projectId).repositories[0].worktrees[0].id
  const eventsBeforeOpen = events.length
  const w = await shell('open', { worktreeId })
  const g = await shell('open', { worktreeId: null })
  assert.equal(spawned.length, 2, 'both shells run a pty')
  assert.equal(w.title, 'Terminal')
  assert.equal(g.title, 'Terminal')
  assert.equal(w.status, 'running')
  assert.equal(g.status, 'running')
  const secrets = [w.id, w.ptyId, g.id, g.ptyId]
  for (const s of secrets) assert.ok(typeof s === 'string' && s.length >= 8, `an id worth searching for: ${s}`)
  return { dir, a, hub, projects, projectId, worktreeId, sessions, plugins, history, historyDir, selections, workflows, workflowRuns, call, events, eventsBeforeOpen, spawned, w, g, secrets, shell }
}

/** No text names a shell's id or its pty */
function assertNoSecret(secrets, text, where) {
  for (const secret of secrets) assert.equal(text.includes(secret), false, `${where} names ${secret}: ${text.slice(0, 300)}`)
}

test('the shells are no session: the project snapshot has none, and no listing or history names them', async (t) => {
  const s = await shellSetup(t)
  const project = s.projects.require(s.projectId)
  assert.deepEqual(project.globalSessions, [])
  for (const repo of project.repositories) for (const wt of repo.worktrees) assert.deepEqual(wt.sessions, [], `${wt.id} has no sessions`)
  assertNoSecret(s.secrets, JSON.stringify(project), 'the project snapshot')

  const listings = {
    list_worktrees: await s.call('list_worktrees', {}),
    load_worktree: await s.call('load_worktree', { worktree: s.worktreeId }),
    list_tasks: await s.call('list_tasks', {}),
    list_workflows: await s.call('list_workflows', {}),
    get_worktree_history: await s.call('get_worktree_history', { worktree: s.worktreeId }),
    get_project_history_1: await s.call('get_project_history', { level: 1 }),
    get_project_history_2: await s.call('get_project_history', {}),
    get_project_history_3: await s.call('get_project_history', { level: 3 }),
    get_project_history_wt: await s.call('get_project_history', { level: 3, worktree: s.worktreeId })
  }
  for (const [tool, out] of Object.entries(listings)) assertNoSecret(s.secrets, JSON.stringify(out), tool)
  const [listed] = listings.list_worktrees
  assert.deepEqual(listed.sessions, [], 'list_worktrees: no sessions in the worktree with a shell')
  // History: nothing at all about a session (none was ever started), so the shells left no entry
  const entries = listings.get_project_history_3.entries ?? listings.get_project_history_3
  assert.ok(Array.isArray(entries), JSON.stringify(listings.get_project_history_3).slice(0, 300))
  assert.equal(JSON.stringify(entries).includes('Terminal'), false, 'no history entry names a "Terminal" tab')
  for (const text of textsUnder(s.historyDir)) assertNoSecret(s.secrets, text, 'the history files')
})

test("get_selected_worktree never reports a shell as the session shown, focus_session can't show one", async (t) => {
  const s = await shellSetup(t)
  const client = { event: () => true }
  s.hub.subscribe(projectTopic(s.projectId), client)
  for (const [where, sessionId] of [[s.worktreeId, s.w.id], [s.worktreeId, s.w.ptyId], [null, s.g.id], [null, s.g.ptyId]]) {
    // A client that shows a shell tab and (wrongly or not) reports its id as the session shown
    s.selections.report(s.projectId, client, { worktreeId: where, sessionId, client: 'desktop' }, true)
    const selected = await s.call('get_selected_worktree', {})
    assert.equal(selected.terminalId, null, `shown ${sessionId}: no session`)
    assertNoSecret(s.secrets, JSON.stringify(selected), 'get_selected_worktree')
  }
  for (const id of s.secrets) assert.ok(REFUSED.includes(await codeOf(s.call('focus_session', { terminalId: id }))), `focus_session ${id}`)
})

test("no MCP tool that takes a session's id reads, types into, closes or changes a shell", async (t) => {
  const s = await shellSetup(t)
  /** Each core tool that names a session by terminalId(s), with the rest of its arguments valid */
  const targeted = (id) => ({
    get_current_session: { terminalId: id },
    focus_session: { terminalId: id },
    request_decision: { terminalId: id, question: 'Which?' },
    report_finding: { terminalId: id, severity: 'minor', title: 'x' },
    send_prompt: { terminalId: id, text: 'echo leaked' },
    enqueue_prompt: { terminalId: id, text: 'echo leaked' },
    remove_queued_prompt: { terminalId: id, index: 0 },
    send_keys: { terminalId: id, keys: ['x', 'enter', 'ctrl-c'] },
    read_terminal: { terminalId: id },
    wait_for_sessions: { terminalIds: [id], timeoutSeconds: 1 },
    close_session: { terminalId: id },
    rename_session: { terminalId: id, title: 'Renamed' },
    mark_session_complete: { terminalId: id },
    restart_session: { terminalId: id }
  })
  const codes = {}
  for (const id of s.secrets) {
    for (const [tool, args] of Object.entries(targeted(id))) {
      const code = await codeOf(s.call(tool, args))
      codes[`${tool}:${code}`] = (codes[`${tool}:${code}`] ?? 0) + 1
      assert.ok(REFUSED.includes(code), `${tool} with ${id === s.w.id || id === s.g.id ? 'a shell id' : 'a shell ptyId'} answered ${code}`)
    }
    // wait_for_sessions with a real-looking mix: still refused, never waits on a shell
    assert.ok(REFUSED.includes(await codeOf(s.call('wait_for_sessions', { terminalIds: s.secrets, until: 'any', timeoutSeconds: 1 }))))
  }
  t.diagnostic(`refusals: ${JSON.stringify(codes)}`)

  // Nothing was typed into the shells, neither was killed, both still run, and their titles are theirs
  assert.deepEqual(s.spawned.map((p) => p.written), [[], []])
  assert.deepEqual(s.spawned.map((p) => p.killed), [false, false])
  const { terminals } = await s.shell('list', {})
  assert.deepEqual(terminals.map((x) => [x.id, x.status, x.title]).sort(), [[s.w.id, 'running', 'Terminal'], [s.g.id, 'running', 'Terminal']].sort())
  assert.equal(s.sessions.hasPluginPty('shell', s.w.ptyId), true)
  assert.equal(s.sessions.hasPluginPty('shell', s.g.ptyId), true)
  // No decision, finding, queue or mark landed anywhere
  assertNoSecret(s.secrets, JSON.stringify(s.projects.require(s.projectId)), 'the project after the refused calls')
})

test('an MCP call that passes a shell id as its terminalId is not attributed to it', async (t) => {
  const s = await shellSetup(t)
  writeFileSync(join(s.a, 'a.txt'), 'one\n')
  const outs = {}
  for (const id of s.secrets) {
    outs[`set_worktree_note ${id}`] = await s.call('set_worktree_note', { worktree: s.worktreeId, note: `n ${id.slice(0, 4)}`, reason: 'r', terminalId: id })
    outs[`set_worktree_custom_tag ${id}`] = await codeOf(s.call('set_worktree_custom_tag', { worktree: s.worktreeId, tag: 'none', terminalId: id }))
    outs[`add_review_comment ${id}`] = await s.call('add_review_comment', { worktree: s.worktreeId, source: { kind: 'uncommitted' }, file: 'a.txt', side: 'new', line: 1, comment: 'c', terminalId: id })
  }
  const saved = await s.call('save_workflow', { workflow: HAND, terminalId: s.w.id })
  outs.save_workflow = saved
  // An agent's new workflow is stored off: the user turns it on
  s.projects.apply(s.projectId, (d) => { d.workflows.find((x) => x.id === saved.id).enabled = true })
  const run = await s.call('run_workflow', { workflow: saved.id, terminalId: s.g.id })
  outs.run_workflow = run
  await s.workflows.settled(s.projectId, run.runId)
  outs.get_workflow_run = await s.call('get_workflow_run', { runId: run.runId })
  outs.list_workflow_runs = await s.call('list_workflow_runs', { workflow: saved.id })
  outs.delete_workflow = await s.call('delete_workflow', { workflow: saved.id, terminalId: s.w.ptyId })
  outs.history = await s.call('get_project_history', { level: 3 })
  outs.worktree_history = await s.call('get_worktree_history', { worktree: s.worktreeId })
  outs.review = await s.call('get_review_comments', { worktree: s.worktreeId })
  for (const [what, out] of Object.entries(outs)) assertNoSecret(s.secrets, JSON.stringify(out), what)
  assert.ok(outs.review.comments.length === 4 && outs.review.comments.every((c) => c.agent === true), 'the comments are an agent\'s, not a session\'s')
  assertNoSecret(s.secrets, JSON.stringify(s.projects.require(s.projectId)), 'the project')
  for (const text of textsUnder(s.historyDir)) assertNoSecret(s.secrets, text, 'the history files')
})

test("no plugin MCP tool that takes a terminalId resolves a shell's id", async (t) => {
  const s = await shellSetup(t)
  const tools = s.plugins.tools(s.projectId).filter((x) => x.definition.inputSchema?.properties?.terminalId)
  const names = tools.map((x) => x.definition.name).sort()
  // The built-ins with a terminalId on this platform: voice and campsite everywhere, sim on macOS
  for (const name of ['speak_summary', 'camp_note', 'camp_trail_report']) assert.ok(names.includes(name), `${name} is on: ${names}`)
  if (process.platform === 'darwin') assert.ok(names.some((n) => n.startsWith('sim_')), `the sim tools are on: ${names}`)
  t.diagnostic(`plugin tools checked: ${names.join(', ')}`)
  // Plausible values for every other argument, so the terminalId is what is refused
  const filler = { summary: 'done', text: 'hello', report: 'done', x: 1, y: 1, fromX: 1, fromY: 1, toX: 2, toY: 2, button: 'home', key: 'home', url: 'https://example.invalid', bundleId: 'com.example.x', path: '/nonexistent.app', lines: 10 }
  for (const id of s.secrets) {
    for (const tool of tools) {
      const code = await codeOf(tool.call({ ...filler, terminalId: id }, { projectId: s.projectId }))
      assert.equal(code, 'NOT_FOUND', `${tool.definition.name} with ${id} answered ${code}`)
    }
  }
  assert.deepEqual(s.spawned.map((p) => p.written), [[], []])
})

test("the shells' output and exit reach no activity listener, and their env has no TREK_* variable", async (t) => {
  const s = await shellSetup(t)
  // Opening them told the feed nothing about a session
  const opened = s.events.slice(s.eventsBeforeOpen)
  assert.deepEqual(opened.filter((e) => String(e.kind).startsWith('session.')), [])
  const before = s.events.length
  s.spawned[0].dataCb('secret output\r\n$ ')
  s.spawned[1].dataCb('more output\r\n')
  // Past the terminal host's parse of that output (an exit mid-parse has xterm warn of a disposed store)
  await new Promise((r) => setTimeout(r, 100))
  s.spawned[1].exitCb(0)
  await new Promise((r) => setImmediate(r))
  const after = s.events.slice(before)
  assert.deepEqual(after.filter((e) => String(e.kind).startsWith('session.')), [])
  for (const e of s.events) assertNoSecret(s.secrets, JSON.stringify(e), `activity event ${e.kind}`)
  // The exit is the plugin's: the Global shell is exited, no session saw it
  const { terminals } = await s.shell('list', {})
  assert.equal(terminals.find((x) => x.id === s.g.id).status, 'exited')
  for (const p of s.spawned) {
    const keys = Object.keys(p.opts.env ?? {})
    assert.ok(keys.length > 0, 'the shell has an env')
    assert.deepEqual(keys.filter((k) => /^TREK_/i.test(k)), [], 'no TREK_* variable')
    for (const v of Object.values(p.opts.env)) assert.equal(String(v).startsWith('planted-'), false, 'no planted TREK value under another name')
  }
})

test('a workflow\'s "Global tab by title" never finds a shell named Terminal', async (t) => {
  const s = await shellSetup(t)
  const project = s.projects.require(s.projectId)
  const ctx = {
    project: { ...project, settings: { ...project.settings, quickButtons: { global: [{ id: 'rc', label: 'Run', text: 'echo hi' }], worktree: [] } } },
    run: { id: 'r1', workflowId: 'w1', workflowName: 'W', subject: null },
    node: wfNode('qb', 'action.quickButton', { buttonId: 'rc', where: 'globalTab', tabTitle: 'Terminal', wait: true }),
    values: {},
    env: { now: () => 0, call: async () => { throw new Error('nothing may be sent') }, sessionStatus: () => ({ running: true }) }
  }
  await assert.rejects(NODE_HANDLERS['action.quickButton'].run(ctx), /no open Global tab named Terminal/)
  // Nothing was sent to either shell
  assert.deepEqual(s.spawned.map((p) => p.written), [[], []])
})

test('turning the shell plugin off ends the shells; still no session or activity saw them', async (t) => {
  const s = await shellSetup(t)
  const before = s.events.length
  s.projects.apply(s.projectId, (d) => { d.settings.plugins = { ...d.settings.plugins, shell: { enabled: false } } })
  s.plugins.settingsChanged(s.projectId)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(s.spawned.map((p) => p.killed), [true, true])
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(s.events.slice(before).filter((e) => String(e.kind).startsWith('session.')), [])
  assertNoSecret(s.secrets, JSON.stringify(await s.call('get_project_history', { level: 3 })), 'history after turning it off')
})
