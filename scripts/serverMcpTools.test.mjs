// scripts/serverMcpTools.test.mjs — trek-dev tools on the server: describing and resolving worktrees, then the tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeWorktree, resolveWorktree } from '../server/src/mcp/describe.ts'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { MCP_INSTRUCTIONS, MCP_TOOLS, coreTools, createToolCaller } from '../server/src/mcp/tools.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { SessionManager } from '../server/src/sessions/manager.ts'
import { AutomationScheduler } from '../server/src/automations/scheduler.ts'
import { BY_TREK, BY_USER, recordHistory, recordSubject } from '../server/src/history/record.ts'
import { describeEvent } from '../src/shared/historyText.ts'
import { HistoryStore } from '../server/src/history/store.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { UiSelections } from '../server/src/ui/selections.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { dispatchV2, isCoreMethod } from '../server/src/v2.ts'
import { WorkflowEngine } from '../server/src/workflows/engine.ts'
import { WorkflowRunStore } from '../server/src/workflows/runStore.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { createGithubPrProvider } from '../plugins/github/server/provider.ts'
import { createWithoutHub } from '../server/src/workers/forward.ts'
import { removeDir } from './testPlatform.mjs'
import { builtinAgents } from './agentsHarness.mjs'

// The server resolves paths as pathContainment's realPath does: on Windows the native realpath,
// which also expands an 8.3 temp folder (C:\Users\RUNNER~1\…) to its long name.
const real = process.platform === 'win32' ? realpathSync.native : realpathSync

// Keep a user's global git config and hooks out of the real git these tests run.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

const s = (id, status = 'idle', extra = {}) => ({ id, title: id, llm: { provider: 'claude' }, queue: ['q'], status, ...extra })
const project = {
  id: 'p', name: 'P',
  settings: { worktreeTags: [{ id: 't1', name: 'Todo', color: '#fff' }], customTags: [{ id: 'c1', name: 'Hot', color: '#f00' }] },
  globalSessions: [],
  repositories: [
    { id: 'ra', name: 'A', path: '/r/a', branchData: { feat: { tag: 't1', customTags: ['c1'], note: 'n', ticket: 'TOW-1', pr: 'https://github.com/o/r/pull/3' } }, worktrees: [
      { id: 'am', name: 'A', path: '/r/a', branch: 'main', isMain: true, loaded: false, sessions: [] },
      { id: 'af', name: 'feat', path: '/r/a-feat', branch: 'feat', isMain: false, loaded: true, dirty: true, ahead: 1, behind: 0, sessions: [s('s1', 'working'), s('s2', 'idle', { decision: { question: 'Which?', at: 1 } })] }
    ] },
    { id: 'rb', name: 'B', path: '/r/b', branchData: {}, worktrees: [
      { id: 'bm', name: 'B', path: '/r/b', branch: 'main', isMain: true, loaded: false, sessions: [] }
    ] }
  ]
}

test('describeWorktree', () => {
  assert.deepEqual(describeWorktree(project, project.repositories[0], project.repositories[0].worktrees[1]), {
    worktree: 'af', repo: 'A', repoId: 'ra', path: '/r/a-feat', branch: 'feat', primary: false, missing: false,
    tag: 'Todo', customTags: ['Hot'], ticket: 'TOW-1', pullRequest: 'https://github.com/o/r/pull/3', watchingPullRequest: false, note: 'n',
    dirty: true, ahead: 1, behind: 0, loaded: true,
    sessions: [
      { terminalId: 's1', title: 's1', status: 'working', llm: { provider: 'claude' }, queue: ['q'], decision: null },
      { terminalId: 's2', title: 's2', status: 'idle', llm: { provider: 'claude' }, queue: ['q'], decision: 'Which?' }
    ]
  })
})

test('resolveWorktree: id, path, then branch or name; ambiguity across repositories', () => {
  assert.equal(resolveWorktree(project, 'af').worktree.id, 'af')
  assert.equal(resolveWorktree(project, '/r/a-feat').worktree.id, 'af')
  assert.equal(resolveWorktree(project, 'feat').worktree.id, 'af')
  assert.throws(() => resolveWorktree(project, 'main'), (e) => e.code === 'BAD_REQUEST' && /A: \/r\/a/.test(e.message) && /B: \/r\/b/.test(e.message))
  assert.throws(() => resolveWorktree(project, 'nope'), (e) => e.code === 'NOT_FOUND')
})

test("resolveWorktree: a path two rows share names home's row (a worker's clone at home's path)", () => {
  const shared = structuredClone(project)
  // The overlay appends worker rows to their home repository: here B's worker row sits in A's list, at B's main path
  shared.repositories[0].worktrees.push({ id: 'kb', name: 'B', path: '/r/b', branch: 'main', isMain: true, loaded: false, sessions: [], server: { id: 'wk', name: 'Box' } })
  assert.equal(resolveWorktree(shared, '/r/b').worktree.id, 'bm')
  assert.equal(resolveWorktree(shared, 'kb').worktree.id, 'kb', 'by id it is the worker row')
  shared.repositories[1].worktrees = []
  assert.equal(resolveWorktree(shared, '/r/b').worktree.id, 'kb', 'the only row there')
})

test('resolveWorktree (SP8): a shared path prefers the calling server\'s row, else home\'s, else the first', () => {
  const shared = structuredClone(project)
  shared.repositories[0].worktrees.push({ id: 'kb', name: 'B', path: '/r/b', branch: 'main', isMain: true, loaded: false, sessions: [], server: { id: 'wk', name: 'Box' } })
  assert.equal(resolveWorktree(shared, '/r/b', 'wk').worktree.id, 'kb', "a bridged call from wk: wk's row")
  assert.equal(resolveWorktree(shared, '/r/b').worktree.id, 'bm', "a home agent's call: home's row")
  assert.equal(resolveWorktree(shared, '/r/b', 'other').worktree.id, 'bm', "a worker with no row there: home's")
  // Two workers share the path and home has none: the caller's
  shared.repositories[1].worktrees = []
  shared.repositories[0].worktrees.push({ id: 'kc', name: 'C', path: '/r/b', branch: 'feat', isMain: false, loaded: false, sessions: [], server: { id: 'wk2', name: 'Pc' } })
  assert.equal(resolveWorktree(shared, '/r/b', 'wk2').worktree.id, 'kc')
  assert.equal(resolveWorktree(shared, '/r/b', 'wk').worktree.id, 'kb')
  assert.equal(resolveWorktree(shared, '/r/b').worktree.id, 'kb', 'no caller: the first')
})

/** A fake pty: records writes, emits output, exits on demand (as in serverSessions.test.mjs). */
function fakeSpawner() {
  const spawned = []
  const spawner = (opts) => {
    const proc = {
      opts, written: [], killed: false, dataCb: () => {}, exitCb: () => {},
      onData(cb) { this.dataCb = cb }, onExit(cb) { this.exitCb = cb },
      write(d) { this.written.push(d) }, resize() {}, pause() {}, resume() {},
      kill() { this.killed = true; setImmediate(() => this.exitCb(129)) },
      emit(d) { this.dataCb(d) }, exit(code) { this.exitCb(code) }
    }
    spawned.push(proc)
    return proc
  }
  return { spawned, spawner }
}

/** A project on a real git repo, a fake pty spawner, and a tool caller for it. */
async function toolSetup(t, opts = {}) {
  const dir = real(mkdtempSync(join(tmpdir(), 'trek-mcp-tools-')))
  t.after(() => removeDir(dir))
  const a = join(dir, 'repos', 'a')
  execFileSync('git', ['init', '-q', '-b', 'main', a], { env: gitEnv })
  execFileSync('git', ['-C', a, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  const configPath = join(dir, 'config.json')
  const registered = { id: 'a', name: 'a', path: a }
  saveConfig(configPath, { repos: [registered] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => {} })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  const { spawned, spawner } = fakeSpawner()
  const jobs = []
  const schedule = (fn, ms) => { const job = { fn, ms, cancelled: false, fired: false }; jobs.push(job); return { cancel: () => { job.cancelled = true } } }
  // A POSIX server's launches on any OS (the fake agents are not on a Windows PATH).
  // The agents on in a project follow the plugin registry below, as server.ts wires them (plugins A1b).
  let plugins
  const enabled = (projectId, pluginId) => plugins?.enabled(projectId, pluginId) ?? true
  const sessions = new SessionManager({ projects, store, hub, spawner, agents: builtinAgents({ serverConfig: (id) => store.agentServerConfig(id), enabled }), schedule, discover: async () => undefined, platform: 'linux' })
  t.after(() => { sessions.stopAll(); poller.stop(); store.close() })
  // The tools' poll timers are unref'd (as in the server, where the listener holds the loop): hold it for the test.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const projectId = projects.create('P', [{ registered, name: undefined }])
  await poller.refresh(a)
  // `extraPlugins` in opts: test plugins registered after the built-ins.
  const extraPlugins = opts.extraPlugins ?? []
  // The built-in plugins, as the server registers them: their project settings and ticket providers.
  plugins = createPluginRegistry({
    plugins: [...BUILTIN_SERVER_PLUGINS, ...extraPlugins],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub,
    projects,
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    env: {},
    warn: () => {}
  })
  const history = new HistoryStore(join(dir, 'history'))
  // The automations scheduler over the real session manager, never started: runs happen only when a tool asks.
  // `automations: false` in opts leaves it out, as a server without one.
  // `automationsNow` is the scheduler's clock, for tests that move it.
  const { mergedFrom, automations: withAutomations = true, automationsNow, extraPlugins: _extraPlugins, workflows: workflowsFor, ...callerOpts } = opts
  const automations = withAutomations ? new AutomationScheduler({ projects, sessions, history, now: automationsNow }) : undefined
  // What the clients show (ui.report); `selections: undefined` in opts leaves it out, as a server without it.
  const selections = new UiSelections(hub)
  // `workflows` in opts (W4a): ({ projects, history, dir }) => ({ workflows, workflowRuns }), the workflow engine the tools get
  const wf = workflowsFor ? workflowsFor({ projects, history, dir }) : {}
  const callerFor = createToolCaller({ store, hub, projects, poller, sessions, plugins, history, automations, selections, ...wf, ...(mergedFrom ? { merged: (pid) => mergedFrom(pid, projects.require(pid)) } : {}), pollMs: 5, graceMs: 10, readyTimeouts: { firstOutputMs: 200, settleMs: 200 }, ...callerOpts })
  /** Fires the one pending 2.5 s quiet timer of a session's current run. */
  const fireQuiet = () => {
    const job = jobs.find((j) => j.ms === 2500 && !j.cancelled && !j.fired)
    assert.ok(job, 'a quiet timer is pending')
    job.fired = true
    job.fn()
  }
  return { call: callerFor(projectId), callerFor, projects, projectId, sessions, spawned, registered, fireQuiet, a, dir, hub, history, selections, automations, ...wf }
}

// speak_summary is the voice plugin's since plugin system phase 1 (scripts/voicePlugin.test.mjs).
test('the tool list matches decision 5', () => {
  assert.deepEqual(MCP_TOOLS.map((t) => t.name).sort(), [
    'add_review_comment', 'answer_workflow_decision', 'archive_task', 'cancel_workflow_run', 'close_session', 'complete_task', 'complete_workflow_step', 'create_worktree', 'delete_automation', 'delete_session_type', 'delete_workflow', 'describe_workflow_steps', 'enqueue_prompt', 'fail_workflow_step', 'focus_session', 'get_current_session', 'get_project_history', 'get_pull_request', 'get_review_comments', 'get_selected_worktree', 'get_stack', 'get_task', 'get_workflow', 'get_workflow_run', 'get_worktree_history',
    'list_automations', 'list_servers', 'list_session_types', 'list_tasks', 'list_workflow_runs', 'list_workflows', 'list_worktrees', 'load_worktree', 'mark_session_complete', 'pause_workflow_run', 'promote_to_primary', 'read_stack_log', 'read_terminal', 'remove_queued_prompt', 'remove_review_comment', 'remove_worktree',
    'rename_session', 'report_finding', 'request_decision', 'rerun_workflow_from_step', 'restart_session', 'resume_workflow_run', 'retry_workflow_step', 'run_automation', 'run_workflow', 'save_automation', 'save_session_type', 'save_task', 'save_workflow', 'send_keys', 'send_prompt', 'set_worktree_custom_tag', 'set_worktree_note',
    'set_worktree_pull_request', 'set_worktree_tag', 'set_worktree_ticket', 'start_session', 'start_stack', 'stop_stack', 'unload_worktree',
    'wait_for_sessions', 'watch_pull_request'
  ])
})

test('list_worktrees and create_worktree', async (t) => {
  const s = await toolSetup(t)
  assert.equal((await s.call('list_worktrees', {})).length, 1)
  const created = await s.call('create_worktree', { branch: 'feat/x' })
  assert.equal(created.branch, 'feat/x')
  assert.equal((await s.call('list_worktrees', {})).length, 2)
})

test('branch data tools: tag by name, custom tag, note, ticket, pull request', async (t) => {
  const s = await toolSetup(t)
  s.projects.apply(s.projectId, (d) => {
    d.settings.worktreeTags = [{ id: 'todo', name: 'Todo', color: '#fff' }]
    d.settings.customTags = [{ id: 'hot', name: 'Hot', color: '#f00' }]
  })
  assert.deepEqual(await s.call('set_worktree_tag', { worktree: 'main', tag: 'todo' }), { branch: 'main', tag: 'Todo' })
  await assert.rejects(s.call('set_worktree_tag', { worktree: 'main', tag: 'nope' }), /Todo/)
  assert.deepEqual(await s.call('set_worktree_custom_tag', { worktree: 'main', tag: 'hot' }), { branch: 'main', customTags: ['Hot'] })
  assert.deepEqual(await s.call('set_worktree_note', { worktree: 'main', note: 'hi' }), { branch: 'main' })
  const ticket = await s.call('set_worktree_ticket', { worktree: 'main', ticket: 'https://linear.app/acme/issue/tow-5/x' })
  assert.deepEqual(ticket, { branch: 'main', ticket: 'TOW-5', url: 'https://linear.app/acme/issue/TOW-5' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://github.com/o/r/pull/9' }), { branch: 'main', pullRequest: 'https://github.com/o/r/pull/9' })
  const data = s.projects.require(s.projectId).repositories[0].branchData.main
  assert.deepEqual([data.tag, data.customTags, data.note, data.ticket, data.pr], ['todo', ['hot'], 'hi', 'TOW-5', 'https://github.com/o/r/pull/9'])
  assert.equal(s.projects.require(s.projectId).settings.linearWorkspace, 'acme')
})

test("get_review_comments: the worktree's draft, each comment outdated or not against its own source now (5c-2)", async (t) => {
  const s = await toolSetup(t)
  assert.deepEqual(await s.call('get_review_comments', { worktree: 'main' }), { worktree: s.projects.require(s.projectId).repositories[0].worktrees[0].id, revision: null, comments: [] })
  writeFileSync(join(s.a, 'a.txt'), 'one\ntwo\n')
  const comment = (id, over) => ({ id, source: { kind: 'uncommitted' }, path: 'a.txt', side: 'new', line: 2, lineText: 'two', body: `c ${id}`, at: 1, ...over })
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].review = {
      revision: 9,
      comments: [
        comment('fresh'),
        comment('changed', { lineText: 'TWO' }),
        comment('nofile', { path: 'gone.txt' }),
        comment('nocommit', { source: { kind: 'commit', sha: 'f'.repeat(40) } })
      ]
    }
  })
  const res = await s.call('get_review_comments', { worktree: 'main' })
  assert.equal(res.revision, 9)
  assert.deepEqual(res.comments.map((c) => [c.id, c.outdated]), [['fresh', false], ['changed', true], ['nofile', true], ['nocommit', null]])
  assert.deepEqual(res.comments[0], { id: 'fresh', file: 'a.txt', side: 'new', line: 2, lineText: 'two', comment: 'c fresh', by: 'the user', agent: false, source: { kind: 'uncommitted' }, sourceLabel: 'Uncommitted changes', outdated: false })
  // Read-only: the draft is as it was.
  assert.equal(s.projects.require(s.projectId).repositories[0].worktrees[0].review.comments.length, 4)
  await assert.rejects(s.call('get_review_comments', { worktree: 'nope' }), (e) => e.code === 'NOT_FOUND')
})

test('get_review_comments: five sources are checked, a sixth is null; another project\'s worktree is NOT_FOUND', async (t) => {
  const s = await toolSetup(t)
  const run = (...args) => execFileSync('git', ['-C', s.a, ...args], { env: gitEnv, encoding: 'utf8' })
  const shas = []
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(s.a, `f${i}.txt`), `line ${i}\n`)
    run('add', '.')
    run('commit', '-q', '-m', `c${i}`)
    shas.push(run('rev-parse', 'HEAD').trim())
  }
  const wt = () => s.projects.require(s.projectId).repositories[0].worktrees[0]
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].review = {
      revision: 3,
      comments: shas.map((sha, i) => ({ id: `c${i}`, source: { kind: 'commit', sha }, path: `f${i}.txt`, side: 'new', line: 1, lineText: `line ${i}`, body: 'b', at: 1 }))
    }
  })
  const res = await s.call('get_review_comments', { worktree: 'main' })
  assert.deepEqual(res.comments.map((c) => c.outdated), [false, false, false, false, false, null])

  // A second project with its own repository: its worktree id is not found from the first.
  const b = join(s.dir, 'repos', 'b')
  execFileSync('git', ['init', '-q', '-b', 'main', b], { env: gitEnv })
  execFileSync('git', ['-C', b, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  const other = s.projects.create('Q', [{ registered: { id: 'b', name: 'b', path: b }, name: undefined }])
  const otherWorktree = s.projects.require(other).repositories[0].worktrees[0].id
  await assert.rejects(s.call('get_review_comments', { worktree: otherWorktree }), (e) => e.code === 'NOT_FOUND')
  assert.equal(wt().review.comments.length, 6)
})

test('watch_pull_request: on (polled at once), off, and its refusals', async (t) => {
  const polled = []
  let available = true
  const prWatch = { available: () => available, availableFor: () => available, pollSoon: (...a) => polled.push(a), forget() {}, dismiss() {} }
  const s = await toolSetup(t, { prWatch })
  const codeOf = (p) => p.then(() => 'ok', (e) => e.code)
  assert.match(await s.call('watch_pull_request', { worktree: 'main' }).catch((e) => e.message), /no linked pull request/)
  await s.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://github.com/o/r/pull/9' })
  assert.deepEqual(await s.call('watch_pull_request', { worktree: 'main' }), { branch: 'main', pullRequest: 'https://github.com/o/r/pull/9', watching: true })
  assert.equal(polled.length, 1)
  assert.equal((await s.call('list_worktrees', {}))[0].watchingPullRequest, true)
  assert.deepEqual(await s.call('watch_pull_request', { worktree: 'main', watch: false }), { branch: 'main', pullRequest: 'https://github.com/o/r/pull/9', watching: false })
  assert.equal((await s.call('list_worktrees', {}))[0].watchingPullRequest, false)
  assert.equal(await codeOf(s.call('watch_pull_request', { worktree: 'main', watch: 'yes' })), 'BAD_REQUEST')
  available = false
  assert.equal(await codeOf(s.call('watch_pull_request', { worktree: 'main' })), 'TOOL_ERROR')
  const bare = await toolSetup(t)
  await bare.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://github.com/o/r/pull/9' })
  assert.match(await bare.call('watch_pull_request', { worktree: 'main' }).catch((e) => e.message), /gh is not installed or not signed in/)
})

test('session types: list, save (create and update by name), delete', async (t) => {
  const s = await toolSetup(t)
  assert.deepEqual(await s.call('list_session_types', {}), [])
  const created = await s.call('save_session_type', { name: 'Review', systemPrompt: 'Review it' })
  assert.equal(created.name, 'Review')
  const updated = await s.call('save_session_type', { name: 'review', initialMessage: 'go' })
  assert.equal(updated.id, created.id)
  assert.equal(updated.initialMessage, 'go')
  assert.equal(updated.systemPrompt, 'Review it')
  // As on the desktop, a name match takes the name as passed: the type is now "review".
  assert.equal(updated.name, 'review')
  assert.deepEqual(await s.call('delete_session_type', { sessionType: 'Review' }), { deleted: 'review' })
  assert.deepEqual(await s.call('list_session_types', {}), [])
})

test('load_worktree and unload_worktree', async (t) => {
  const s = await toolSetup(t)
  assert.deepEqual(await s.call('load_worktree', { worktree: 'main' }), { loaded: true, sessions: [] })
  assert.deepEqual(await s.call('unload_worktree', { worktree: 'main' }), { unloaded: true })
})

test('remove_worktree deletes a worktree, keeps its branch, and refuses dirty, loaded or primary ones', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('create_worktree', { branch: 'feat/rm' })
  writeFileSync(join(created.path, 'scratch.txt'), 'x')
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/rm' }), (err) => err.code === 'GIT_ERROR' && err.details?.reason === 'dirty')
  assert.ok(existsSync(created.path))
  await s.call('load_worktree', { worktree: 'feat/rm' })
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/rm', force: true }), (err) => err.code === 'IN_USE')
  await s.call('unload_worktree', { worktree: 'feat/rm' })
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/rm', force: 'yes' }), /force must be a boolean/)
  assert.deepEqual(await s.call('remove_worktree', { worktree: 'feat/rm', force: true }), { removed: true, path: created.path, branch: 'feat/rm' })
  assert.equal(existsSync(created.path), false)
  assert.equal((await s.call('list_worktrees', {})).length, 1)
  assert.match(execFileSync('git', ['-C', s.a, 'branch', '--list', 'feat/rm'], { encoding: 'utf8' }), /feat\/rm/)
  await assert.rejects(s.call('remove_worktree', { worktree: 'main' }), /main worktree cannot be removed/)
})

test('start_session, get_current_session and close_session', async (t) => {
  const s = await toolSetup(t)
  const { terminalId, status } = await s.call('start_session', { worktree: 'main' })
  assert.equal(status, 'idle')
  const current = await s.call('get_current_session', { terminalId })
  assert.equal(current.terminalId, terminalId)
  assert.equal(current.worktree.worktree, s.projects.require(s.projectId).repositories[0].worktrees[0].id)
  assert.deepEqual(await s.call('close_session', { terminalId }), { closed: true })
  await assert.rejects(s.call('get_current_session', { terminalId }), /No session/)
})

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Long readiness timeouts: only the session's own output and quiet timer can make it ready.
const SLOW_READY = { readyTimeouts: { firstOutputMs: 10_000, settleMs: 10_000 } }

test('send_prompt waits for the agent to be ready, then pastes', async (t) => {
  const s = await toolSetup(t, SLOW_READY)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const proc = s.spawned.at(-1)
  const pending = s.call('send_prompt', { terminalId, text: 'hello' })
  await delay(20)
  assert.deepEqual(proc.written, [], 'nothing is sent before the first output')
  proc.emit('ready')
  await delay(20)
  assert.deepEqual(proc.written, [], 'nothing is sent while the agent is still working')
  s.fireQuiet()
  assert.deepEqual(await pending, { sent: true })
  assert.equal(proc.written[0], 'hello')
})

test('start_session with a prompt sends it once the agent is ready', async (t) => {
  const s = await toolSetup(t, SLOW_READY)
  const pending = s.call('start_session', { worktree: 'main', prompt: 'do it' })
  await delay(20)
  const proc = s.spawned.at(-1)
  assert.deepEqual(proc.written, [], 'nothing is sent before the first output')
  proc.emit('ready')
  await delay(20)
  assert.deepEqual(proc.written, [], 'nothing is sent while the agent is still working')
  s.fireQuiet()
  const r = await pending
  assert.equal(r.promptSent, true)
  assert.equal(proc.written[0], 'do it')
})

test('start_session: no promptSent without a prompt; an oversized prompt starts nothing', async (t) => {
  const s = await toolSetup(t)
  const plain = await s.call('start_session', { worktree: 'main' })
  assert.equal('promptSent' in plain, false)
  const before = s.spawned.length
  assert.equal(await codeOf(s.call('start_session', { worktree: 'main', prompt: 'x'.repeat(1024 * 1024 + 1) })), 'BAD_REQUEST')
  assert.equal(s.spawned.length, before)
})

test('start_session returns the session id when its prompt cannot be sent', async (t) => {
  const s = await toolSetup(t, SLOW_READY)
  // The session exits before it is ready.
  let pending = s.call('start_session', { worktree: 'main', prompt: 'p' })
  await delay(20)
  s.spawned.at(-1).exit(1)
  let r = await pending
  assert.equal(typeof r.terminalId, 'string')
  assert.equal(r.status, 'exited')
  assert.equal(r.promptSent, false)
  assert.match(r.reason, /exited/)
  // The session is closed before it is ready.
  pending = s.call('start_session', { worktree: 'main', prompt: 'p' })
  await delay(20)
  const id = s.projects.require(s.projectId).repositories[0].worktrees[0].sessions.at(-1).id
  await s.call('close_session', { terminalId: id })
  r = await pending
  assert.deepEqual({ ...r, reason: undefined }, { terminalId: id, status: 'closed', promptSent: false, reason: undefined })
  assert.match(r.reason, /closed/)
  // The client goes away before it is ready.
  const ac = new AbortController()
  pending = s.call('start_session', { worktree: 'main', prompt: 'p' }, ac.signal)
  await delay(20)
  ac.abort()
  r = await pending
  assert.equal(r.promptSent, false)
  assert.match(r.reason, /client disconnected/)
  assert.deepEqual(s.spawned.at(-1).written, [])
})

test('a client that disconnects stops the tool: nothing is sent', async (t) => {
  const s = await toolSetup(t, SLOW_READY)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const proc = s.spawned.at(-1)
  const gone = new AbortController()
  gone.abort()
  await assert.rejects(s.call('send_prompt', { terminalId, text: 'x' }, gone.signal), /client disconnected/)
  await assert.rejects(s.call('start_session', { worktree: 'main', prompt: 'x' }, gone.signal), /client disconnected/)
  const ac = new AbortController()
  const pending = s.call('send_prompt', { terminalId, text: 'x' }, ac.signal)
  await delay(20)
  ac.abort()
  await assert.rejects(pending, /client disconnected/)
  proc.emit('ready')
  await s.sessions.terminals.settledAll()
  s.fireQuiet()
  await delay(20)
  assert.deepEqual(proc.written, [])
  // wait_for_sessions stops too.
  const wac = new AbortController()
  const waiting = s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 600 }, wac.signal)
  proc.emit('more')
  await s.sessions.terminals.settledAll()
  await delay(20)
  wac.abort()
  await assert.rejects(waiting, /client disconnected/)
})

test('enqueue_prompt and remove_queued_prompt', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  assert.deepEqual(await s.call('enqueue_prompt', { terminalId, text: 'a' }), { queue: ['a'] })
  await s.call('enqueue_prompt', { terminalId, text: 'b' })
  assert.deepEqual(await s.call('remove_queued_prompt', { terminalId, index: 0 }), { removed: 'a', queue: ['b'] })
  await assert.rejects(s.call('remove_queued_prompt', { terminalId, index: 5 }), /index/)
})

test('send_keys maps named keys and counts as input', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  assert.deepEqual(await s.call('send_keys', { terminalId, keys: ['esc', 'y', 'enter'] }), { sent: 3 })
  assert.deepEqual(s.spawned.at(-1).written, ['\x1b', 'y', '\r'])
  // Answering a prompt that rang the bell clears attention, as typing does.
  s.spawned.at(-1).emit('Allow? \x07')
  await s.sessions.terminals.settled(s.projects.require(s.projectId).repositories[0].worktrees[0].sessions[0].ptyId)
  assert.equal((await s.call('get_current_session', { terminalId })).status, 'attention')
  await s.call('send_keys', { terminalId, keys: ['y'] })
  assert.equal((await s.call('get_current_session', { terminalId })).status, 'working')
})

test('read_terminal reads the headless screen', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  s.spawned.at(-1).emit('line one\r\nline two\r\n')
  const r = await s.call('read_terminal', { terminalId, lines: 1 })
  assert.deepEqual(r, { status: 'working', output: 'line two' })
})

test('wait_for_sessions: any, all with a timeout, and closed sessions', async (t) => {
  const s = await toolSetup(t)
  const a = (await s.call('start_session', { worktree: 'main' })).terminalId
  const b = (await s.call('start_session', { worktree: 'main' })).terminalId
  s.spawned[0].emit('x')
  await s.sessions.terminals.settledAll()
  s.spawned[1].emit('x')
  await s.sessions.terminals.settledAll()
  s.fireQuiet() // the first quiet timer belongs to session a: a settles to idle, b stays working
  const any = await s.call('wait_for_sessions', { terminalIds: [a, b], until: 'any', timeoutSeconds: 1 })
  assert.equal(any.timedOut, false)
  const all = await s.call('wait_for_sessions', { terminalIds: [a, b], timeoutSeconds: 0.05 })
  assert.equal(all.timedOut, true)
  assert.deepEqual(all.sessions.map((x) => x.status), ['idle', 'working'])
  // A session that disappears during the wait counts as settled and reports closed.
  s.spawned[0].emit('y') // a is working again: nothing holds yet
  const waiting = s.call('wait_for_sessions', { terminalIds: [b, a], until: 'any', timeoutSeconds: 1 })
  let closing
  setTimeout(() => { closing = s.call('close_session', { terminalId: a }) }, 20)
  const closed = await waiting
  assert.deepEqual(await closing, { closed: true })
  assert.equal(closed.timedOut, false)
  assert.deepEqual(closed.sessions, [{ terminalId: b, status: 'working' }, { terminalId: a, status: 'closed' }])
  // An id that is already gone when the wait starts is an error, as on the desktop.
  await assert.rejects(s.call('wait_for_sessions', { terminalIds: [b, a] }), /No session/)
})

test('tools see only their own project', async (t) => {
  const s = await toolSetup(t)
  const other = s.projects.create('Other', [{ registered: s.registered, name: undefined }])
  const otherCall = s.callerFor(other)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  await assert.rejects(otherCall('get_current_session', { terminalId }), /No session/)
})

const codeOf = (promise) => promise.then(() => 'ok', (e) => e.code)

/** A second real git repo, registered and polled, for multi-repo and cross-project cases. */
async function secondRepo(s, name = 'b') {
  const dir = join(s.dir, 'repos', name)
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env: gitEnv })
  execFileSync('git', ['-C', dir, 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv })
  return { id: name, name, path: dir }
}

test('a second project cannot reach the first project worktrees by id, path or branch', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('create_worktree', { branch: 'feat/x' })
  const b = await secondRepo(s)
  const other = s.projects.create('Other', [{ registered: b, name: undefined }])
  const otherCall = s.callerFor(other)
  for (const ref of [created.worktree, created.path, 'feat/x']) {
    assert.equal(await codeOf(otherCall('load_worktree', { worktree: ref })), 'NOT_FOUND', ref)
    assert.equal(await codeOf(otherCall('set_worktree_note', { worktree: ref, note: 'x' })), 'NOT_FOUND', ref)
  }
})

test('create_worktree: repo is required, ambiguous or unknown in a multi-repo project', async (t) => {
  const s = await toolSetup(t)
  const b = await secondRepo(s)
  const dup = await secondRepo(s, 'a2')
  const multi = s.projects.create('Multi', [{ registered: s.registered, name: undefined }, { registered: b, name: undefined }, { registered: dup, name: 'b', }])
  const call = s.callerFor(multi)
  assert.equal(await codeOf(call('create_worktree', { branch: 'x' })), 'BAD_REQUEST')
  assert.equal(await codeOf(call('create_worktree', { branch: 'x', repo: 'nope' })), 'NOT_FOUND')
  // Two repositories called "b": the name is ambiguous, an id is not.
  assert.equal(await codeOf(call('create_worktree', { branch: 'x', repo: 'b' })), 'BAD_REQUEST')
})

test('create_worktree with existingBranch checks out a branch that exists', async (t) => {
  const s = await toolSetup(t)
  execFileSync('git', ['-C', s.a, 'branch', 'old'], { env: gitEnv })
  assert.notEqual(await codeOf(s.call('create_worktree', { branch: 'old' })), 'ok')
  const created = await s.call('create_worktree', { branch: 'old', existingBranch: true })
  assert.equal(created.branch, 'old')
  assert.equal(created.repoId, s.projects.require(s.projectId).repositories[0].id)
})

test('tags: clear, custom off, unknown custom, wrong types', async (t) => {
  const s = await toolSetup(t)
  s.projects.apply(s.projectId, (d) => {
    d.settings.worktreeTags = [{ id: 'todo', name: 'Todo', color: '#fff' }]
    d.settings.customTags = [{ id: 'hot', name: 'Hot', color: '#f00' }]
  })
  await s.call('set_worktree_tag', { worktree: 'main', tag: 'todo' })
  assert.deepEqual(await s.call('set_worktree_tag', { worktree: 'main' }), { branch: 'main', tag: null })
  assert.equal(s.projects.require(s.projectId).repositories[0].branchData.main?.tag ?? null, null)
  await s.call('set_worktree_custom_tag', { worktree: 'main', tag: 'hot' })
  assert.deepEqual(await s.call('set_worktree_custom_tag', { worktree: 'main', tag: 'Hot', enabled: false }), { branch: 'main', customTags: [] })
  assert.equal(await codeOf(s.call('set_worktree_custom_tag', { worktree: 'main', tag: 'cold' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_tag', { worktree: 'main', tag: 5 })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_custom_tag', { worktree: 'main', tag: 'hot', enabled: 'false' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_note', { worktree: 'main', note: 7 })), 'BAD_REQUEST')
  // Nothing was cleared by the refused calls.
  assert.deepEqual(s.projects.require(s.projectId).repositories[0].branchData.main?.customTags ?? [], [])
})

test('tickets: numbers, Azure DevOps URLs, unrecognised input, wrong types', async (t) => {
  const s = await toolSetup(t)
  const n = await s.call('set_worktree_ticket', { worktree: 'main', ticket: 123 })
  assert.equal(n.ticket, '123')
  assert.equal(s.projects.require(s.projectId).repositories[0].branchData.main.ticket, '123')
  const ado = await s.call('set_worktree_ticket', { worktree: 'main', ticket: 'https://dev.azure.com/o/p/_workitems/edit/42' })
  assert.equal(ado.ticket, '42')
  assert.equal(ado.url, 'https://dev.azure.com/o/p/_workitems/edit/42')
  assert.equal(s.projects.require(s.projectId).settings.azureDevOpsBaseUrl, 'https://dev.azure.com/o/p')
  assert.equal(await codeOf(s.call('set_worktree_ticket', { worktree: 'main', ticket: 'not a ticket' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_ticket', { worktree: 'main', ticket: { id: 1 } })), 'BAD_REQUEST')
  assert.equal(s.projects.require(s.projectId).repositories[0].branchData.main.ticket, '42')
  assert.deepEqual(await s.call('set_worktree_ticket', { worktree: 'main' }), { branch: 'main', ticket: null })
})

test("tickets go through the project's trackers: one turned off refuses its ids and URLs, naming those on", async (t) => {
  const s = await toolSetup(t)
  const linear = await s.call('set_worktree_ticket', { worktree: 'main', ticket: 'https://linear.app/acme/issue/TOW-5' })
  assert.deepEqual(linear, { branch: 'main', ticket: 'TOW-5', url: 'https://linear.app/acme/issue/TOW-5' })
  assert.equal(s.projects.require(s.projectId).settings.linearWorkspace, 'acme')
  s.projects.apply(s.projectId, (d) => {
    d.settings.plugins = { linear: { enabled: false } }
  })
  const err = await s.call('set_worktree_ticket', { worktree: 'main', ticket: 'TOW-6' }).catch((e) => e)
  assert.equal(err.code, 'BAD_REQUEST')
  assert.match(err.message, /Unrecognised ticket "TOW-6"\. Use an Azure DevOps work item id or URL\./)
  assert.equal(s.projects.require(s.projectId).repositories[0].branchData.main.ticket, 'TOW-5', 'the stored ticket is kept')
  s.projects.apply(s.projectId, (d) => {
    d.settings.plugins = { linear: { enabled: false }, 'azure-devops': { enabled: false } }
  })
  const none = await s.call('set_worktree_ticket', { worktree: 'main', ticket: '12' }).catch((e) => e)
  assert.match(none.message, /No ticket tracker is on in this project/)
})

test('pull requests: #n inferred from another branch PR, none to infer from, wrong types', async (t) => {
  const s = await toolSetup(t)
  await s.call('create_worktree', { branch: 'feat' })
  assert.equal(await codeOf(s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: '#42' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: 'nope' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: true })), 'BAD_REQUEST')
  await s.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://github.com/o/r/pull/9' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: '#42' }), { branch: 'feat', pullRequest: 'https://github.com/o/r/pull/42' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: 43 }), { branch: 'feat', pullRequest: 'https://github.com/o/r/pull/43' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'feat' }), { branch: 'feat', pullRequest: null })
})

test('save_session_type: by id, unknown id, llm null, rename clash, bad arguments', async (t) => {
  const s = await toolSetup(t)
  const one = await s.call('save_session_type', { name: 'One', systemPrompt: 'p', llm: { provider: 'codex' } })
  assert.equal(one.llm.provider, 'codex')
  const two = await s.call('save_session_type', { name: 'Two' })
  const renamed = await s.call('save_session_type', { id: one.id, name: 'Uno', llm: null })
  assert.equal(renamed.name, 'Uno')
  assert.equal(renamed.systemPrompt, 'p')
  assert.equal('llm' in renamed, false)
  assert.equal(await codeOf(s.call('save_session_type', { id: 'nope', name: 'X' })), 'NOT_FOUND')
  assert.equal(await codeOf(s.call('save_session_type', { id: 5, name: 'X' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { id: two.id, name: ' uno ' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { name: 'x'.repeat(201) })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { id: two.id, name: 'a\nb' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { name: 'Big', systemPrompt: 'x'.repeat(100_001) })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { name: 'Big', initialMessage: 'x'.repeat(100_001) })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('save_session_type', { name: 'Big', systemPrompt: 5 })), 'BAD_REQUEST')
  assert.deepEqual((await s.call('list_session_types', {})).map((x) => x.name), ['Uno', 'Two'])
})

test('save_session_type caps the number of types', async (t) => {
  const s = await toolSetup(t)
  s.projects.apply(s.projectId, (d) => {
    d.settings.sessionTypes = Array.from({ length: 100 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, systemPrompt: '' }))
  })
  assert.equal(await codeOf(s.call('save_session_type', { name: 'One more' })), 'BAD_REQUEST')
  assert.equal((await s.call('save_session_type', { id: 't0', name: 'Renamed' })).name, 'Renamed')
})

test('delete_session_type: unknown type is NOT_FOUND, and malformed saved entries do not break the lookup', async (t) => {
  const s = await toolSetup(t)
  assert.equal(await codeOf(s.call('delete_session_type', { sessionType: 'nope' })), 'NOT_FOUND')
  s.projects.apply(s.projectId, (d) => { d.settings.sessionTypes = [{ id: 'z' }, { id: 'k', name: 'Keep', systemPrompt: '' }] })
  assert.equal(await codeOf(s.call('delete_session_type', { sessionType: 'nope' })), 'NOT_FOUND')
  assert.deepEqual(await s.call('list_session_types', {}), [{ id: 'z' }, { id: 'k', name: 'Keep', systemPrompt: '' }])
})

test('request_decision flags the session for every client; typing answers it; bad arguments', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  assert.deepEqual(await s.call('request_decision', { terminalId, question: ' Use Postgres or SQLite? ' }), { notified: true })
  const session = () => s.projects.require(s.projectId).repositories[0].worktrees[0].sessions[0]
  assert.equal(session().decision.question, 'Use Postgres or SQLite?')
  assert.equal((await s.call('get_current_session', { terminalId })).decision, 'Use Postgres or SQLite?')
  assert.equal((await s.call('list_worktrees', {}))[0].sessions[0].decision, 'Use Postgres or SQLite?')
  await s.call('send_keys', { terminalId, keys: ['1', 'enter'] })
  assert.equal(session().decision, undefined)
  assert.equal((await s.call('get_current_session', { terminalId })).decision, null)
  await assert.rejects(s.call('request_decision', { terminalId, question: '  ' }), (e) => e.code === 'BAD_REQUEST' && /question is required/.test(e.message))
  await assert.rejects(s.call('request_decision', { terminalId, question: 7 }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(s.call('request_decision', { question: 'q' }), (e) => e.code === 'BAD_REQUEST' && /terminalId/.test(e.message))
  await assert.rejects(s.call('request_decision', { terminalId: 'nope', question: 'q' }), (e) => e.code === 'NOT_FOUND')
  const other = s.callerFor(s.projects.create('Q', [{ registered: s.registered, name: undefined }]))
  await assert.rejects(other('request_decision', { terminalId, question: 'q' }), (e) => e.code === 'NOT_FOUND', 'another project cannot flag it')
})

test('Global sessions: only get_current_session and request_decision reach them', async (t) => {
  const s = await toolSetup(t)
  const { sessionId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, cols: 80, rows: 24 })
  const me = await s.call('get_current_session', { terminalId: sessionId })
  assert.equal(me.terminalId, sessionId)
  assert.equal(me.worktree, null)
  assert.deepEqual(await s.call('request_decision', { terminalId: sessionId, question: 'Which repo?' }), { notified: true })
  assert.equal(s.projects.require(s.projectId).globalSessions[0].decision.question, 'Which repo?')
  const calls = [
    ['send_prompt', { terminalId: sessionId, text: 'x' }],
    ['enqueue_prompt', { terminalId: sessionId, text: 'x' }],
    ['remove_queued_prompt', { terminalId: sessionId, index: 0 }],
    ['send_keys', { terminalId: sessionId, keys: ['y'] }],
    ['read_terminal', { terminalId: sessionId }],
    ['close_session', { terminalId: sessionId }],
    ['rename_session', { terminalId: sessionId, title: 'x' }],
    ['mark_session_complete', { terminalId: sessionId }],
    ['restart_session', { terminalId: sessionId }],
    ['wait_for_sessions', { terminalIds: [sessionId], timeoutSeconds: 0.01 }]
  ]
  for (const [name, args] of calls) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'BAD_REQUEST' && /the Global session can't be targeted by tools/.test(e.message), name)
  }
  assert.deepEqual(s.spawned.at(-1).written, [])
  assert.equal(s.projects.require(s.projectId).globalSessions.length, 1)
})

test('wait_for_sessions: dedupes ids, caps their number, refuses non-strings', async (t) => {
  const s = await toolSetup(t)
  const a = (await s.call('start_session', { worktree: 'main' })).terminalId
  s.spawned.at(-1).emit('x')
  await s.sessions.terminals.settledAll()
  s.fireQuiet()
  const r = await s.call('wait_for_sessions', { terminalIds: [a, a], timeoutSeconds: 1 })
  assert.deepEqual(r.sessions, [{ terminalId: a, status: 'idle' }])
  const many = Array.from({ length: 51 }, (_, i) => `id${i}`)
  await assert.rejects(s.call('wait_for_sessions', { terminalIds: many }), (e) => e.code === 'BAD_REQUEST' && /50/.test(e.message))
  await assert.rejects(s.call('wait_for_sessions', { terminalIds: [a, 5] }), (e) => e.code === 'BAD_REQUEST' && e.message === 'terminalIds must be strings')
})

test('wait_for_sessions: until all succeeds once every session settles', async (t) => {
  const s = await toolSetup(t)
  const a = (await s.call('start_session', { worktree: 'main' })).terminalId
  const b = (await s.call('start_session', { worktree: 'main' })).terminalId
  s.spawned[0].emit('x')
  s.spawned[1].emit('x')
  const waiting = s.call('wait_for_sessions', { terminalIds: [a, b], timeoutSeconds: 5 })
  await delay(20)
  s.fireQuiet()
  s.fireQuiet()
  const r = await waiting
  assert.equal(r.timedOut, false)
  assert.deepEqual(r.sessions.map((x) => x.status), ['idle', 'idle'])
})

test('wait_for_sessions reads one project snapshot per poll', async (t) => {
  let sleeps = 0
  const sleep = (ms) => { sleeps++; return new Promise((resolve) => setTimeout(resolve, ms)) }
  const s = await toolSetup(t, { sleep })
  const ids = []
  for (let i = 0; i < 5; i++) {
    ids.push((await s.call('start_session', { worktree: 'main' })).terminalId)
    s.spawned.at(-1).emit('x') // working
  }
  await s.sessions.terminals.settledAll()
  const require = s.projects.require.bind(s.projects)
  let reads = 0
  s.projects.require = (id) => { reads++; return require(id) }
  sleeps = 0
  const r = await s.call('wait_for_sessions', { terminalIds: ids, timeoutSeconds: 0.1 })
  s.projects.require = require
  assert.equal(r.timedOut, true)
  assert.ok(sleeps > 3, `polled ${sleeps} times`)
  assert.ok(reads <= sleeps + 4, `${reads} snapshots for ${sleeps} polls`)
})

test('at most 16 tool waits run at once per project', async (t) => {
  const s = await toolSetup(t, SLOW_READY)
  const { terminalId } = await s.call('start_session', { worktree: 'main' }) // no output yet: send_prompt waits
  const ac = new AbortController()
  const waits = Array.from({ length: 16 }, () => s.call('send_prompt', { terminalId, text: 'x' }, ac.signal))
  await assert.rejects(s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 1 }), (e) => e.code === 'CAPACITY' && /too many waits in progress/.test(e.message))
  await assert.rejects(s.call('send_prompt', { terminalId, text: 'x' }), (e) => e.code === 'CAPACITY')
  await assert.rejects(s.call('start_session', { worktree: 'main', prompt: 'x' }), (e) => e.code === 'CAPACITY')
  ac.abort()
  for (const w of waits) await assert.rejects(w, /client disconnected/)
  // The slots are free again.
  const r = await s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 0.02 })
  assert.equal(r.timedOut, true)
  assert.deepEqual(s.spawned[0].written, [])
})

test('a restarted complete session is not settled until its first output', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  s.spawned.at(-1).emit('x')
  s.sessions.markComplete({ projectId: s.projectId, sessionId: terminalId, complete: true })
  await s.call('unload_worktree', { worktree: 'main' })
  await s.call('load_worktree', { worktree: 'main' }) // restarts its pty
  assert.equal(s.spawned.length, 2)
  assert.equal((await s.call('get_current_session', { terminalId })).status, 'complete')
  assert.equal(s.sessions.hasOutput(terminalId), false)
  const quiet = await s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 0.05 })
  assert.equal(quiet.timedOut, true)
  const waiting = s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 1 })
  await delay(20)
  s.spawned.at(-1).emit('hello')
  const r = await waiting
  assert.equal(r.timedOut, false)
  assert.deepEqual(r.sessions, [{ terminalId, status: 'complete' }])
})

test('send_prompt, send_keys and read_terminal on stopped sessions; bad arguments', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  assert.equal(await codeOf(s.call('send_prompt', { terminalId, text: '' })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('send_prompt', { terminalId, text: '   ' })), 'BAD_REQUEST')
  await s.call('enqueue_prompt', { terminalId, text: 'a' })
  for (const index of [true, '0', 0.5, null]) {
    assert.equal(await codeOf(s.call('remove_queued_prompt', { terminalId, index })), 'BAD_REQUEST', String(index))
  }
  s.spawned.at(-1).exit(0)
  assert.equal((await s.call('get_current_session', { terminalId })).status, 'exited')
  await assert.rejects(s.call('send_prompt', { terminalId, text: 'x' }), (e) => e.code === 'BAD_REQUEST' && /exited/.test(e.message))
  assert.equal(await codeOf(s.call('send_keys', { terminalId, keys: ['y'] })), 'BAD_REQUEST')
  assert.equal(await codeOf(s.call('read_terminal', { terminalId })), 'BAD_REQUEST')
})

test('read_terminal: a session that stops while the screen settles is not running', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const proc = s.spawned.at(-1)
  const terminals = s.sessions.terminals
  const settled = terminals.settled
  terminals.settled = async () => { proc.exit(0) }
  t.after(() => { terminals.settled = settled })
  await assert.rejects(s.call('read_terminal', { terminalId }), (e) => e.code === 'BAD_REQUEST' && e.message === 'the session is not running')
})

test('read_terminal clamps lines', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  s.spawned.at(-1).emit('one\r\ntwo\r\nthree\r\n')
  const read = async (lines) => (await s.call('read_terminal', { terminalId, lines })).output
  assert.equal(await read(0), 'one\ntwo\nthree') // 0 is the default, 80
  assert.equal(await read(-1), 'three')
  assert.equal(await read(2.5), 'two\nthree')
  assert.equal(await read(1e9), 'one\ntwo\nthree')
})

test('history: MCP changes record MCP, the session named by terminalId and the reason; get_worktree_history reads them', async (t) => {
  const s = await toolSetup(t)
  s.projects.apply(s.projectId, (d) => { d.settings.worktreeTags = [{ id: 'todo', name: 'Todo', color: '#fff' }] })
  // A saved session in the main checkout, for terminalId to name (no pty needed).
  const terminalId = 'term-1'
  const title = 'Fix login'
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].sessions.push({ id: terminalId, title, llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  await s.call('set_worktree_tag', { worktree: 'main', tag: 'todo', reason: '  starting work  ', terminalId })
  await s.call('set_worktree_ticket', { worktree: 'main', ticket: '', terminalId: 'not-a-session' })
  await s.call('set_worktree_note', { worktree: 'main', note: 'n' })
  const repoId = s.projects.require(s.projectId).repositories[0].id
  const events = s.history.list(s.projectId, repoId, 'main').events
  assert.deepEqual(events.map((e) => [e.kind, e.actor, e.reason]), [
    ['note', { kind: 'mcp' }, undefined],
    ['status', { kind: 'mcp', terminalId, sessionTitle: title }, 'starting work']
  ])
  await assert.rejects(s.call('set_worktree_note', { worktree: 'main', note: 'm', reason: 'x'.repeat(501) }), /at most 500/)
  await assert.rejects(s.call('set_worktree_note', { worktree: 'main', note: 'm', reason: 5 }), /reason must be a string/)
  const read = await s.call('get_worktree_history', { worktree: 'main', limit: 1 })
  assert.equal(read.branch, 'main')
  assert.equal(read.more, true)
  assert.deepEqual(read.entries.map(({ at, id, ...rest }) => rest), [{ change: 'Note added', by: 'MCP' }])
  assert.match(read.entries[0].at, /^\d{4}-\d\d-\d\dT/)
  const older = await s.call('get_worktree_history', { worktree: 'main', before: read.entries[0].id })
  assert.deepEqual([older.entries.map((e) => e.change), older.more], [[describeEvent(events[1])], false])
})

test('every changing tool takes reason and terminalId', () => {
  for (const name of ['set_worktree_tag', 'set_worktree_custom_tag', 'set_worktree_note', 'set_worktree_ticket', 'set_worktree_pull_request', 'watch_pull_request', 'create_worktree', 'remove_worktree', 'promote_to_primary']) {
    const props = MCP_TOOLS.find((tool) => tool.name === name).inputSchema.properties
    assert.ok(props.reason && props.terminalId, name)
  }
})

test('history: get_worktree_history names the user plainly, not "You"', async (t) => {
  const s = await toolSetup(t)
  const repoId = s.projects.require(s.projectId).repositories[0].id
  recordHistory({ history: s.history }, s.projectId, repoId, 'main', [{ kind: 'note', to: { text: 'hi' } }], BY_USER)
  const read = await s.call('get_worktree_history', { worktree: 'main' })
  assert.deepEqual(read.entries.map((e) => e.by), ['the user'])
})

test('history: get_project_history reads the project feed by level, types and worktree', async (t) => {
  const s = await toolSetup(t)
  const repoId = s.projects.require(s.projectId).repositories[0].id
  const ctx = { history: s.history }
  recordHistory(ctx, s.projectId, repoId, 'main', [{ kind: 'created', to: { text: '/x' } }], BY_USER, 1000)
  recordSubject(ctx, s.projectId, { type: 'task', id: 't1', name: 'Fix it' }, 'task.completed', {}, { actor: { kind: 'mcp', sessionTitle: 'Claude' }, reason: 'done' }, 2000)
  recordSubject(ctx, s.projectId, { type: 'session', id: 's1', name: 'Claude' }, 'session.started', { context: { repoId, branch: 'main' } }, BY_USER, 3000)
  recordSubject(ctx, s.projectId, { type: 'automation', id: 'a1', name: 'Nightly' }, 'automation.run', { to: { text: 'failed' }, detail: 'schedule · CAPACITY' }, BY_TREK, 4000)
  recordSubject(ctx, s.projectId, { type: 'session', id: 's2', name: 'Elsewhere' }, 'session.started', { context: { repoId, branch: 'other' } }, BY_USER, 5000)
  const read = async (args) => (await s.call('get_project_history', args))
  const subjects = async (args) => (await read(args)).entries.map((e) => e.subject)
  const def = await read({})
  assert.equal(def.more, false)
  assert.deepEqual(def.entries.map(({ at, id, ...rest }) => rest), [
    { type: 'automation', subject: 'Nightly', change: describeEvent(s.history.feed(s.projectId, { types: ['automation'] }).events[0]), by: 'Trek', detail: 'schedule · CAPACITY' },
    { type: 'task', subject: 'Fix it', change: describeEvent(s.history.feed(s.projectId, { types: ['task'] }).events[0]), by: 'MCP · Claude', reason: 'done' },
    { type: 'worktree', subject: 'main', change: describeEvent(s.history.feed(s.projectId, { types: ['worktree'] }).events[0]), by: 'the user', worktree: 'main' }
  ])
  assert.equal(def.entries[0].at, new Date(4000).toISOString())
  assert.deepEqual(await subjects({ level: 3 }), ['Elsewhere', 'Nightly', 'Claude', 'Fix it', 'main'])
  assert.deepEqual(await subjects({ level: 1, types: ['task'] }), ['Fix it'])
  assert.deepEqual(await subjects({ level: 3, worktree: 'main' }), ['Claude', 'main'])
  assert.equal((await read({ level: 3, worktree: 'main' })).entries[0].worktree, 'main', "a session names its context's branch")
  const one = await read({ level: 3, limit: 1 })
  assert.deepEqual([one.entries.length, one.more], [1, true])
  assert.equal(typeof one.entries[0].id, 'string')
  const next = await read({ level: 3, limit: 1, before: one.entries[0].id })
  assert.deepEqual([next.entries.map((e) => e.subject), next.more], [['Nightly'], true])
  assert.deepEqual((await read({ level: '1' })).entries.map((e) => e.subject), ['Nightly', 'Fix it', 'main'], 'a level given as a string')
  await assert.rejects(read({ level: '4' }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(read({ before: 5 }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(read({ level: 4 }), (e) => e.code === 'BAD_REQUEST')
  await assert.rejects(read({ types: ['bogus'] }), (e) => e.code === 'BAD_REQUEST')
})

test('history: create_worktree and remove_worktree record created and removed as MCP; a bad reason changes nothing', async (t) => {
  const s = await toolSetup(t)
  const repoId = s.projects.require(s.projectId).repositories[0].id
  await assert.rejects(s.call('create_worktree', { branch: 'feat/bad', reason: 7 }), /reason must be a string/)
  assert.equal((await s.call('list_worktrees', {})).length, 1)
  assert.equal(s.history.list(s.projectId, repoId, 'feat/bad').events.length, 0)
  const created = await s.call('create_worktree', { branch: 'feat/h', reason: 'for the task' })
  await s.call('remove_worktree', { worktree: 'feat/h', reason: 'done' })
  const events = s.history.list(s.projectId, repoId, 'feat/h').events
  const by = (kind) => events.find((e) => e.kind === kind)
  assert.deepEqual([by('created')?.actor, by('created')?.reason], [{ kind: 'mcp' }, 'for the task'])
  assert.deepEqual([by('removed')?.actor, by('removed')?.reason], [{ kind: 'mcp' }, 'done'])
  assert.ok(created.path)
})

test('history: a bad reason on set_worktree_ticket with a URL writes no settings; a terminalId from another project is ignored', async (t) => {
  const s = await toolSetup(t)
  const before = JSON.stringify(s.projects.require(s.projectId).settings)
  await assert.rejects(s.call('set_worktree_ticket', { worktree: 'main', ticket: 'https://linear.app/ws/issue/TOW-1', reason: 'x'.repeat(501) }), /at most 500/)
  assert.equal(JSON.stringify(s.projects.require(s.projectId).settings), before)
  const other = s.projects.create('Q', [{ registered: s.registered, name: undefined }])
  s.projects.apply(other, (d) => {
    d.repositories[0].worktrees[0].sessions.push({ id: 'foreign', title: 'Foreign', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  await s.call('set_worktree_note', { worktree: 'main', note: 'n', terminalId: 'foreign' })
  const repoId = s.projects.require(s.projectId).repositories[0].id
  assert.deepEqual(s.history.list(s.projectId, repoId, 'main').events[0].actor, { kind: 'mcp' })
})

const MORNING = { name: 'Morning', prompt: 'Check the PRs', cron: '0 9 * * *', timezone: 'America/New_York' }

test('save_automation creates with defaults and list_automations lists it', async (t) => {
  const s = await toolSetup(t)
  assert.deepEqual(await s.call('list_automations', {}), [])
  const created = await s.call('save_automation', { name: 'Morning', prompt: 'Check the PRs', cron: '0 9 * * *' })
  assert.equal(created.name, 'Morning')
  assert.equal(created.cron, '0 9 * * *')
  assert.equal(created.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.equal(created.enabled, true)
  assert.ok(!Number.isNaN(Date.parse(created.nextRun)), 'nextRun is a time')
  assert.deepEqual(created.history, [])
  assert.equal('llm' in created, false)
  assert.equal('runSession' in created, false)
  assert.deepEqual((await s.call('list_automations', {})).map((a) => a.id), [created.id])
  for (const missing of ['name', 'prompt', 'cron']) {
    const args = { ...MORNING }
    delete args[missing]
    await assert.rejects(s.call('save_automation', args), (e) => e.code === 'BAD_REQUEST' && e.message.includes(`${missing} is required to create an automation`), missing)
  }
})

test('save_automation updates by name or id, changing only what is passed', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('save_automation', { ...MORNING, llm: { provider: 'claude' } })
  const off = await s.call('save_automation', { automation: 'morning', enabled: false })
  assert.equal(off.id, created.id)
  assert.deepEqual([off.name, off.prompt, off.cron, off.timezone, off.enabled, off.llm], ['Morning', 'Check the PRs', '0 9 * * *', 'America/New_York', false, { provider: 'claude' }])
  assert.equal('nextRun' in off, false)
  const moved = await s.call('save_automation', { automation: created.id, cron: '30 8 * * *', llm: null, enabled: true })
  assert.deepEqual([moved.cron, moved.enabled, 'llm' in moved], ['30 8 * * *', true, false])
  assert.equal((await s.call('list_automations', {})).length, 1)
})

test('save_automation refusals: unknown and ambiguous references, a cron under 5 minutes, the 51st', async (t) => {
  const s = await toolSetup(t)
  const one = await s.call('save_automation', MORNING)
  const two = await s.call('save_automation', MORNING)
  assert.notEqual(one.id, two.id, 'without `automation` a save always creates')
  await assert.rejects(s.call('save_automation', { automation: 'Morning', enabled: false }), (e) => e.code === 'BAD_REQUEST' && e.message.includes(one.id) && e.message.includes(two.id))
  await assert.rejects(s.call('save_automation', { automation: 'nope', enabled: false }), (e) => e.code === 'NOT_FOUND' && /Morning/.test(e.message))
  await assert.rejects(s.call('save_automation', { ...MORNING, cron: '* * * * *' }), (e) => e.code === 'BAD_REQUEST' && /every 5 minutes/.test(e.message))
  await assert.rejects(s.call('save_automation', { ...MORNING, timezone: 'Mars/Olympus' }), (e) => e.code === 'BAD_REQUEST' && /IANA timezone/.test(e.message))
  s.projects.apply(s.projectId, (d) => {
    d.automations = Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, name: `A${i}`, prompt: 'p', schedule: { cron: '0 9 * * *', tz: 'UTC' }, enabled: false, createdAt: 0, lastSlot: 0, history: [] }))
  })
  await assert.rejects(s.call('save_automation', MORNING), (e) => e.code === 'CAPACITY')
})

test('delete_automation removes one, by name', async (t) => {
  const s = await toolSetup(t)
  await s.call('save_automation', MORNING)
  assert.deepEqual(await s.call('delete_automation', { automation: 'Morning' }), { deleted: 'Morning' })
  assert.deepEqual(await s.call('list_automations', {}), [])
  await assert.rejects(s.call('delete_automation', { automation: 'Morning' }), (e) => e.code === 'NOT_FOUND')
})

test('run_automation runs it in its run tab and records the run; a busy tab is CONFLICT', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('save_automation', MORNING)
  const { terminalId } = await s.call('run_automation', { automation: 'Morning' })
  const tab = s.projects.require(s.projectId).globalSessions.find((g) => g.id === terminalId)
  assert.deepEqual(tab.context, { kind: 'automation', automationId: created.id })
  let [listed] = await s.call('list_automations', {})
  assert.equal(listed.runSession.terminalId, terminalId)
  assert.deepEqual(listed.history.map((r) => [r.trigger, r.outcome]), [['manual', 'ran']])
  // The tab's run started a moment ago, so it is still busy.
  await assert.rejects(s.call('run_automation', { automation: created.id }), (e) => e.code === 'CONFLICT')
  ;[listed] = await s.call('list_automations', {})
  assert.deepEqual(listed.history.map((r) => [r.trigger, r.outcome]), [['manual', 'skipped'], ['manual', 'ran']])
  assert.ok(listed.history[0].error, 'the skip says why')
})

test('history: run_automation names the calling session; save_task and save_automation record as MCP', async (t) => {
  const s = await toolSetup(t)
  const terminalId = 'term-1'
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].sessions.push({ id: terminalId, title: 'Fix login', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  await s.call('save_automation', MORNING)
  await s.call('run_automation', { automation: 'Morning', terminalId, reason: '  checking the fix  ' })
  const [run, created] = s.history.feed(s.projectId, { types: ['automation'] }).events
  assert.deepEqual([run.kind, run.actor, run.reason], ['automation.run', { kind: 'mcp', terminalId, sessionTitle: 'Fix login' }, 'checking the fix'])
  const props = MCP_TOOLS.find((tool) => tool.name === 'run_automation').inputSchema.properties
  assert.ok(props.reason && props.terminalId)
  await assert.rejects(s.call('run_automation', { automation: 'Morning', reason: 5 }), /reason must be a string/)
  assert.deepEqual([created.kind, created.actor], ['automation.created', { kind: 'mcp' }])
  await s.call('save_task', { title: 'Fix login' })
  const [task] = s.history.feed(s.projectId, { types: ['task'] }).events
  assert.deepEqual([task.kind, task.subject.name, task.actor], ['task.created', 'Fix login', { kind: 'mcp' }])
})

test('the automation tools say so on a server without automations', async (t) => {
  const s = await toolSetup(t, { automations: false })
  for (const [name, args] of [['list_automations', {}], ['save_automation', MORNING], ['delete_automation', { automation: 'x' }], ['run_automation', { automation: 'x' }]]) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'TOOL_ERROR' && /this server runs no automations/.test(e.message), name)
  }
})

test("read_terminal and wait_for_sessions take an automation's run tab; tools that act on a session still refuse it", async (t) => {
  const s = await toolSetup(t)
  await s.call('save_automation', MORNING)
  const { terminalId } = await s.call('run_automation', { automation: 'Morning' })
  const read = await s.call('read_terminal', { terminalId })
  assert.equal(typeof read.output, 'string')
  const waited = await s.call('wait_for_sessions', { terminalIds: [terminalId], timeoutSeconds: 0.05 })
  assert.equal(waited.sessions[0].terminalId, terminalId)
  const refused = [
    ['send_prompt', { terminalId, text: 'x' }],
    ['enqueue_prompt', { terminalId, text: 'x' }],
    ['remove_queued_prompt', { terminalId, index: 0 }],
    ['send_keys', { terminalId, keys: ['y'] }],
    ['close_session', { terminalId }]
  ]
  for (const [name, args] of refused) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'BAD_REQUEST' && /the Global session can't be targeted by tools/.test(e.message), name)
  }
})

test('run_automation: CONFLICT while the run tab is working (as when a run calls it on itself); it runs again in the same tab once done', async (t) => {
  let clock = Date.now()
  const s = await toolSetup(t, { automationsNow: () => clock })
  await s.call('save_automation', MORNING)
  const { terminalId } = await s.call('run_automation', { automation: 'Morning' })
  // Past the window in which a tab counts as busy just for having started.
  clock += 60_000
  const setStatus = (status) => s.projects.apply(s.projectId, (d) => { d.globalSessions.find((g) => g.id === terminalId).status = status })
  setStatus('working')
  await assert.rejects(s.call('run_automation', { automation: 'Morning' }), (e) => e.code === 'CONFLICT')
  setStatus('done')
  assert.deepEqual(await s.call('run_automation', { automation: 'Morning' }), { terminalId })
})

test("add_review_comment writes a labelled comment on a line the diff shows; remove_review_comment takes only an agent's", async (t) => {
  const s = await toolSetup(t)
  writeFileSync(join(s.a, 'a.txt'), 'one\ntwo\n')
  const main = () => s.projects.require(s.projectId).repositories[0].worktrees[0]
  const source = { kind: 'uncommitted' }
  const added = await s.call('add_review_comment', { worktree: 'main', file: 'a.txt', line: 2, comment: 'Why two?', source })
  assert.deepEqual(added, {
    worktree: main().id,
    revision: main().review.revision,
    comment: { id: added.comment.id, file: 'a.txt', side: 'new', line: 2, lineText: 'two', comment: 'Why two?', by: 'an agent', agent: true, source, sourceLabel: 'Uncommitted changes', outdated: false }
  })
  assert.deepEqual(main().review.comments[0].by, { kind: 'mcp' })

  // A call that names its session is labelled with the session's title.
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].sessions.push({ id: 's1', title: 'Review 2', llm: { provider: 'claude' }, queue: [], status: 'idle' })
  })
  const named = await s.call('add_review_comment', { worktree: 'main', file: 'a.txt', line: 1, comment: 'And one?', source, terminalId: 's1' })
  assert.equal(named.comment.by, 'Review 2')
  assert.equal(named.comment.lineText, 'one')
  assert.deepEqual((await s.call('get_review_comments', { worktree: 'main' })).comments.map((c) => c.by), ['an agent', 'Review 2'])

  const refused = [
    [{ file: 'a.txt', line: 9, comment: 'x', source }, /line 9 of a\.txt is not in Uncommitted changes/],
    [{ file: 'a.txt', line: 1, side: 'old', comment: 'x', source }, /removed line 1 of a\.txt is not in Uncommitted changes/],
    [{ file: 'nope.txt', line: 1, comment: 'x', source }, /nope\.txt has no changes in Uncommitted changes/],
    [{ file: 'a.txt', line: 1, side: 'left', comment: 'x', source }, /side must be "old" or "new"/],
    [{ file: 'a.txt', line: 0, comment: 'x', source }, /line must be a whole number/],
    [{ file: 'a.txt', line: 1, comment: '  ', source }, /comment must not be empty/],
    [{ file: 'a.txt', line: 1, source }, /comment is required/],
    [{ line: 1, comment: 'x', source }, /file is required/],
    [{ file: 'a.txt', line: 1, comment: 'x', source: { kind: 'staged' } }, /source\.kind/]
  ]
  for (const [args, message] of refused) {
    await assert.rejects(s.call('add_review_comment', { worktree: 'main', ...args }), (e) => e.code === 'BAD_REQUEST' && message.test(e.message), JSON.stringify(args))
  }
  assert.equal(main().review.comments.length, 2, 'a refused comment is not added')

  // The user's own comment stays out of an agent's reach.
  s.projects.apply(s.projectId, (d) => {
    const w = d.repositories[0].worktrees[0]
    w.review = { ...w.review, comments: [...w.review.comments, { id: 'mine', source, path: 'a.txt', side: 'new', line: 2, lineText: 'two', body: 'mine', at: 1 }] }
  })
  await assert.rejects(s.call('remove_review_comment', { worktree: 'main', id: 'mine' }), (e) => e.code === 'BAD_REQUEST' && /the user's/.test(e.message))
  assert.deepEqual(await s.call('remove_review_comment', { worktree: 'main', id: added.comment.id }), { worktree: main().id, removed: added.comment.id })
  await assert.rejects(s.call('remove_review_comment', { worktree: 'main', id: added.comment.id }), (e) => e.code === 'NOT_FOUND')
  assert.deepEqual(main().review.comments.map((c) => c.id), [named.comment.id, 'mine'])
})

test('add_review_comment: a removed line (side old), an unknown terminalId and a stray reason', async (t) => {
  const s = await toolSetup(t)
  writeFileSync(join(s.a, 'a.txt'), 'one\ntwo\n')
  execFileSync('git', ['-C', s.a, 'add', '.'], { env: gitEnv })
  execFileSync('git', ['-C', s.a, 'commit', '-q', '-m', 'a'], { env: gitEnv })
  writeFileSync(join(s.a, 'a.txt'), 'one\n')
  const source = { kind: 'uncommitted' }
  const old = await s.call('add_review_comment', { worktree: 'main', file: 'a.txt', line: 2, side: 'old', comment: 'Why drop it?', source, terminalId: 'no-such-session', reason: 7 })
  assert.deepEqual([old.comment.side, old.comment.line, old.comment.lineText, old.comment.by, old.comment.agent], ['old', 2, 'two', 'an agent', true])
})

test('rename_session, mark_session_complete and restart_session', async (t) => {
  const s = await toolSetup(t)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const session = () => s.projects.require(s.projectId).repositories[0].worktrees[0].sessions.find((x) => x.id === terminalId)

  assert.deepEqual(await s.call('rename_session', { terminalId, title: '  Fix the login  ' }), { terminalId, title: 'Fix the login' })
  assert.equal(session().title, 'Fix the login')
  for (const title of [undefined, '', '   ', 7, 'a\x1bb', 'x'.repeat(5000)]) {
    await assert.rejects(s.call('rename_session', { terminalId, title }), (e) => e.code === 'BAD_REQUEST', JSON.stringify(title))
  }
  assert.equal(session().title, 'Fix the login')
  await assert.rejects(s.call('rename_session', { terminalId: 'nope', title: 'x' }), (e) => e.code === 'NOT_FOUND')

  assert.deepEqual(await s.call('mark_session_complete', { terminalId }), { terminalId, status: 'complete' })
  assert.deepEqual(await s.call('mark_session_complete', { terminalId, complete: false }), { terminalId, status: 'idle' })
  // Clearing a session that is not complete leaves its status alone.
  assert.deepEqual(await s.call('mark_session_complete', { terminalId, complete: false }), { terminalId, status: 'idle' })
  await assert.rejects(s.call('mark_session_complete', { terminalId, complete: 'yes' }), (e) => e.code === 'BAD_REQUEST' && /complete must be a boolean/.test(e.message))

  await assert.rejects(s.call('restart_session', { terminalId }), (e) => e.code === 'BAD_REQUEST' && /the session is running/.test(e.message))
  s.spawned.at(-1).exit(0)
  assert.equal(session().status, 'exited')
  const before = s.spawned.length
  const restarted = await s.call('restart_session', { terminalId })
  assert.equal(restarted.terminalId, terminalId)
  assert.equal(typeof restarted.status, 'string')
  assert.equal(s.spawned.length, before + 1, 'the agent was launched again')
  assert.deepEqual([s.spawned.at(-1).opts.cols, s.spawned.at(-1).opts.rows], [120, 32])
  await assert.rejects(s.call('restart_session', { terminalId }), (e) => e.code === 'BAD_REQUEST' && /the session is running/.test(e.message))
})

test('get_pull_request: the linked pull request now, and its refusals', async (t) => {
  const url = 'https://github.com/o/r/pull/9'
  let available = true
  let answer = { number: 9, state: 'OPEN', mergeable: 'CONFLICTING', headSha: 'abc', checks: 'failing', failed: ['build', 'lint'], commentTimes: ['2026-01-01T00:00:00Z', '2026-01-02T03:04:05Z'] }
  const reads = []
  const prWatch = {
    available: () => available, availableFor: () => available, pollSoon() {}, forget() {}, dismiss() {},
    read: async (_provider, pr) => {
      reads.push(pr)
      if (answer instanceof Error) throw answer
      return answer
    }
  }
  const s = await toolSetup(t, { prWatch })
  const refusal = (p) => p.then(() => ['ok', ''], (e) => [e.code, e.message])

  assert.match((await refusal(s.call('get_pull_request', { worktree: 'main' })))[1], /main has no linked pull request/)
  await s.call('set_worktree_pull_request', { worktree: 'main', pullRequest: url })
  assert.deepEqual(await s.call('get_pull_request', { worktree: 'main' }), {
    branch: 'main', pullRequest: url, number: 9, state: 'open', mergeable: 'conflicting', checks: 'failing', failedChecks: ['build', 'lint'],
    headSha: 'abc', comments: 2, lastCommentAt: '2026-01-02T03:04:05Z', watching: false
  })
  assert.deepEqual(reads, [{ url, number: 9, label: '#9' }])

  // Watched, with a notice showing, and no comments from others.
  await s.call('watch_pull_request', { worktree: 'main' })
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].prNotice = { title: 'PR #9', text: 'Checks failed', url, at: Date.UTC(2026, 0, 3) }
  })
  answer = { number: 9, state: 'MERGED', mergeable: 'UNKNOWN', headSha: 'def', checks: 'passing', failed: [], commentTimes: [] }
  assert.deepEqual(await s.call('get_pull_request', { worktree: 'main' }), {
    branch: 'main', pullRequest: url, number: 9, state: 'merged', mergeable: 'unknown', checks: 'passing', failedChecks: [],
    headSha: 'def', comments: 0, watching: true, lastNotice: { text: 'Checks failed', at: '2026-01-03T00:00:00.000Z' }
  })

  answer = new Error('HTTP 502: bad gateway')
  assert.deepEqual(await refusal(s.call('get_pull_request', { worktree: 'main' })), ['TOOL_ERROR', `Could not read ${url}: HTTP 502: bad gateway`])
  available = false
  const signedOut = await refusal(s.call('get_pull_request', { worktree: 'main' }))
  assert.equal(signedOut[0], 'TOOL_ERROR')
  assert.match(signedOut[1], /gh is not installed or not signed in/)

  // A link no provider on for the project owns (as an older client's branch.setPr could store).
  s.projects.apply(s.projectId, (d) => { d.repositories[0].branchData.main = { pr: 'https://example.com/x' } })
  available = true
  const notOwned = await refusal(s.call('get_pull_request', { worktree: 'main' }))
  assert.equal(notOwned[0], 'BAD_REQUEST')
  assert.match(notOwned[1], /no pull request provider is on for/)

  // A provider whose parse throws: the link is not one it can read (BAD_REQUEST, not an internal error).
  const throwing = { ...createGithubPrProvider(async () => ''), parse: () => { throw new Error('boom') } }
  const odd = await toolSetup(t, { prWatch, plugins: { prProviders: () => [throwing] } })
  odd.projects.apply(odd.projectId, (d) => { d.repositories[0].branchData.main = { pr: url } })
  const thrown = await refusal(odd.call('get_pull_request', { worktree: 'main' }))
  assert.equal(thrown[0], 'BAD_REQUEST')
  assert.match(thrown[1], /no pull request provider is on for/)

  // A server with no watcher at all.
  const bare = await toolSetup(t)
  await bare.call('set_worktree_pull_request', { worktree: 'main', pullRequest: url })
  assert.match((await refusal(bare.call('get_pull_request', { worktree: 'main' })))[1], /gh is not installed or not signed in/)
})

test("set_worktree_pull_request resolves through the project's PR providers; none on: the error says so", async (t) => {
  const s = await toolSetup(t)
  await s.call('create_worktree', { branch: 'feat' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://www.github.com/acme/app/pull/12/files' }), { branch: 'main', pullRequest: 'https://github.com/acme/app/pull/12' })
  assert.deepEqual(await s.call('set_worktree_pull_request', { worktree: 'feat', pullRequest: '#13' }), { branch: 'feat', pullRequest: 'https://github.com/acme/app/pull/13' })
  // A number with nothing linked to infer the repository from.
  const fresh = await toolSetup(t)
  const refused = await fresh.call('set_worktree_pull_request', { worktree: 'main', pullRequest: '13' }).catch((e) => e)
  assert.equal(refused.code, 'BAD_REQUEST')
  assert.match(refused.message, /GitHub pull request link/)
  // No provider on for the project.
  const none = await toolSetup(t, { plugins: { prProviders: () => [] } })
  const noneErr = await none.call('set_worktree_pull_request', { worktree: 'main', pullRequest: 'https://github.com/o/r/pull/9' }).catch((e) => e)
  assert.equal(noneErr.code, 'BAD_REQUEST')
  assert.match(noneErr.message, /No pull request provider is on/)
})

test('get_pull_request reads through the owning provider; a made-up provider works the same', async (t) => {
  const EX = 'https://code.example/app/pr/5'
  const reads = []
  const example = {
    id: 'example', hint: 'an Example link', signInName: 'example-cli',
    parse: (i) => (i === EX ? { url: EX, number: 5, label: '!5' } : null),
    owns: (u) => u === EX,
    read: async (pr) => { reads.push(pr.url); return { number: 5, state: 'OPEN', mergeable: 'MERGEABLE', headSha: 'h1', checks: 'failing', failed: ['build'], commentTimes: [] } }
  }
  let available = true
  const prWatch = {
    available: () => available, availableFor: () => available, pollSoon() {}, forget() {}, dismiss() {},
    read: (provider, pr) => provider.read(pr)
  }
  const s = await toolSetup(t, { prWatch, plugins: { prProviders: () => [example] } })
  const refusal = (p) => p.then(() => ['ok', ''], (e) => [e.code, e.message])
  s.projects.apply(s.projectId, (d) => { d.repositories[0].branchData.main = { pr: EX } })
  const got = await s.call('get_pull_request', { worktree: 'main' })
  assert.equal(got.number, 5)
  assert.equal(got.state, 'open')
  assert.equal(got.checks, 'failing')
  assert.deepEqual(got.failedChecks, ['build'])
  assert.deepEqual(reads, [EX])

  available = false
  const signedOut = await refusal(s.call('get_pull_request', { worktree: 'main' }))
  assert.equal(signedOut[0], 'TOOL_ERROR')
  assert.match(signedOut[1], /example-cli is not installed or not signed in/)

  available = true
  s.projects.apply(s.projectId, (d) => { d.repositories[0].branchData.main = { pr: 'https://elsewhere.example/x/1' } })
  const notOwned = await refusal(s.call('get_pull_request', { worktree: 'main' }))
  assert.equal(notOwned[0], 'BAD_REQUEST')
  assert.match(notOwned[1], /no pull request provider is on for/)
})

test("the PR tools' descriptions name no host", () => {
  for (const name of ['set_worktree_pull_request', 'watch_pull_request', 'get_pull_request']) {
    const def = MCP_TOOLS.find((t) => t.name === name)
    assert.doesNotMatch(def.description, /GitHub|\bgh\b/, name)
  }
})

test('get_selected_worktree and focus_session act on the most recently used client', async (t) => {
  const s = await toolSetup(t)
  const topic = `project:${s.projectId}`
  const client = () => {
    const events = []
    const w = { events, send() {}, event: (event, payload) => (events.push([event, payload]), true) }
    s.hub.subscribe(topic, w)
    return w
  }
  const noClient = (e) => e.code === 'BAD_REQUEST' && /No Trek client has this project open/.test(e.message)
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const main = s.projects.require(s.projectId).repositories[0].worktrees[0]

  await assert.rejects(s.call('get_selected_worktree', {}), noClient)
  await assert.rejects(s.call('focus_session', { terminalId }), noClient)

  const desktop = client()
  s.selections.report(s.projectId, desktop, { worktreeId: main.id, sessionId: terminalId, client: 'desktop' }, true)
  const shown = await s.call('get_selected_worktree', {})
  assert.equal(shown.worktree.worktree, main.id)
  assert.deepEqual([shown.terminalId, shown.client], [terminalId, 'desktop'])
  assert.ok(!Number.isNaN(Date.parse(shown.at)))

  // A phone used after it is the one that counts; ids it reports that no longer exist read as null.
  await new Promise((resolve) => setTimeout(resolve, 2))
  const phone = client()
  s.selections.report(s.projectId, phone, { worktreeId: 'gone', sessionId: 'gone', client: 'phone' }, true)
  assert.deepEqual({ ...(await s.call('get_selected_worktree', {})), at: 0 }, { worktree: null, terminalId: null, client: 'phone', at: 0 })

  assert.deepEqual(await s.call('focus_session', { terminalId }), { focused: true, client: 'phone' })
  assert.deepEqual(phone.events, [['ui.focus', { projectId: s.projectId, worktreeId: main.id, sessionId: terminalId }]])
  assert.deepEqual(desktop.events, [])
  await assert.rejects(s.call('focus_session', { terminalId: 'nope' }), (e) => e.code === 'NOT_FOUND')

  // The session moved since the report (a promote, before the client reports again): the worktree is the session's own.
  s.selections.report(s.projectId, phone, { worktreeId: 'elsewhere', sessionId: terminalId, client: 'phone' }, true)
  const moved = await s.call('get_selected_worktree', {})
  assert.deepEqual([moved.worktree.worktree, moved.terminalId], [main.id, terminalId])
  // A session gone since: the reported worktree, if it still exists.
  s.selections.report(s.projectId, phone, { worktreeId: main.id, sessionId: 'gone', client: 'phone' }, true)
  const stale = await s.call('get_selected_worktree', {})
  assert.deepEqual([stale.worktree.worktree, stale.terminalId], [main.id, null])

  // A client that cannot take the event now is not "no client": the refusal says so, and noClient's words are not used.
  phone.event = () => false
  await assert.rejects(s.call('focus_session', { terminalId }), (e) => e.code === 'BAD_REQUEST' && /phone/.test(e.message) && /could not be asked/.test(e.message) && !noClient(e))
  phone.event = (event, payload) => (phone.events.push([event, payload]), true)

  // A Global session can be what a client shows, but cannot be focused by a tool.
  const { sessionId: globalId } = s.sessions.start({ projectId: s.projectId, worktreeId: null, cols: 80, rows: 24 })
  s.selections.report(s.projectId, phone, { worktreeId: null, sessionId: globalId, client: 'phone' }, true)
  assert.deepEqual({ ...(await s.call('get_selected_worktree', {})), at: 0 }, { worktree: null, terminalId: globalId, client: 'phone', at: 0 })
  await assert.rejects(s.call('focus_session', { terminalId: globalId }), (e) => e.code === 'BAD_REQUEST' && /the Global session can't be targeted by tools/.test(e.message))

  // A server without selection tracking.
  const bare = await toolSetup(t, { selections: undefined })
  await assert.rejects(bare.call('get_selected_worktree', {}), (e) => e.code === 'TOOL_ERROR')
})

test("run_automation refuses a run that would restart its own tab, however quiet that tab looks", async (t) => {
  let clock = Date.now()
  const s = await toolSetup(t, { automationsNow: () => clock })
  await s.call('save_automation', MORNING)
  const { terminalId } = await s.call('run_automation', { automation: 'Morning' })
  // Past the just-started window, and the tab reads as done: only the caller's id tells this is the run itself.
  clock += 60_000
  s.projects.apply(s.projectId, (d) => { d.globalSessions.find((g) => g.id === terminalId).status = 'done' })
  const spawnedBefore = s.spawned.length
  await assert.rejects(s.call('run_automation', { automation: 'Morning', terminalId }), (e) => e.code === 'CONFLICT' && /can't run itself again/.test(e.message))
  assert.equal(s.spawned.length, spawnedBefore, 'nothing was launched')
  assert.deepEqual((await s.call('list_automations', {}))[0].history.map((r) => r.outcome), ['ran'], 'and nothing was recorded')
  await assert.rejects(s.call('run_automation', { automation: 'Morning', terminalId: 7 }), (e) => e.code === 'BAD_REQUEST')
  // Another session, or no terminalId, runs it as before.
  await s.call('save_automation', { ...MORNING, name: 'Other' })
  assert.equal(typeof (await s.call('run_automation', { automation: 'Other', terminalId })).terminalId, 'string', 'a run may start another automation')
  assert.deepEqual(await s.call('run_automation', { automation: 'Morning', terminalId: 'someone-else' }), { terminalId })
})

test('remove_worktree (plugins E1) tears down what the plan ticks by default and says so; teardown: false skips it', async (t) => {
  const log = []
  const probe = {
    manifest: { id: 'probe', version: '1.0.0', name: 'Probe', description: '', defaultEnabled: true },
    setup: () => ({
      handlers: {},
      worktreeLifecycle: {
        plan: async () => [{ id: 'vm', label: 'Stop the VM', checked: true }, { id: 'cache', label: 'Drop the cache', checked: false }],
        teardown: async (_ctx, worktree, op, ids) => void log.push([worktree.branch, op, ids])
      }
    })
  }
  const s = await toolSetup(t, { extraPlugins: [probe] })
  await s.call('create_worktree', { branch: 'feat/a' })
  await s.call('create_worktree', { branch: 'feat/b' })
  const removed = await s.call('remove_worktree', { worktree: 'feat/a' })
  assert.deepEqual([removed.removed, removed.tornDown], [true, ['Stop the VM']])
  assert.deepEqual(log, [['feat/a', 'remove', ['vm']]])
  const skipped = await s.call('remove_worktree', { worktree: 'feat/b', teardown: false })
  assert.deepEqual([skipped.removed, skipped.tornDown], [true, undefined])
  assert.ok(!('tornDown' in skipped))
  assert.equal(log.length, 1)
  await assert.rejects(s.call('remove_worktree', { worktree: 'main', teardown: 'no' }), /teardown must be a boolean/)
})

test("remove_worktree (plugins E3): a participant whose plan failed is named and nothing is removed; teardown: false still removes", async (t) => {
  const broken = {
    manifest: { id: 'probe', version: '1.0.0', name: 'Probe', description: '', defaultEnabled: true },
    setup: () => ({
      handlers: {},
      worktreeLifecycle: {
        plan: async () => {
          throw new Error('colima list failed')
        },
        teardown: async () => {}
      }
    })
  }
  const s = await toolSetup(t, { extraPlugins: [broken] })
  const created = await s.call('create_worktree', { branch: 'feat/a' })
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/a' }), (err) => {
    assert.equal(err.code, 'TOOL_ERROR')
    assert.equal(err.message, "couldn't check probe before removing; retry, or pass teardown: false to remove it without tearing down")
    return true
  })
  assert.ok(existsSync(created.path), 'nothing removed')
  assert.equal((await s.call('remove_worktree', { worktree: 'feat/a', teardown: false })).removed, true)
  assert.equal(existsSync(created.path), false)
})

test('remove_worktree (plugins E1): a loaded worktree is refused before its plan is asked; a failed teardown says what was already done', async (t) => {
  let planned = 0
  const plugin = (id, label, teardown) => ({
    manifest: { id, version: '1.0.0', name: id, description: '', defaultEnabled: true },
    setup: () => ({
      handlers: {},
      worktreeLifecycle: {
        plan: async () => (planned++, [{ id: 'x', label, checked: true }]),
        teardown
      }
    })
  })
  const s = await toolSetup(t, {
    extraPlugins: [
      plugin('first', 'Stop the VM', async () => {}),
      plugin('second', 'Drop the cache', async () => {
        throw new Error('it is stuck')
      })
    ]
  })
  const created = await s.call('create_worktree', { branch: 'feat/a' })
  await s.call('load_worktree', { worktree: 'feat/a' })
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/a' }), (err) => err.code === 'IN_USE')
  assert.equal(planned, 0, 'no plan for a worktree that is refused anyway')
  await s.call('unload_worktree', { worktree: 'feat/a' })
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/a' }), (err) => {
    assert.equal(err.details?.reason, 'teardown')
    assert.match(err.message, /Couldn't drop the cache: it is stuck/)
    assert.match(err.message, /\(already done: Stop the VM\); pass teardown: false to remove it without tearing down$/)
    return true
  })
  assert.ok(existsSync(created.path))
})

test("coreTools (plugins A1): the agent enums are the server's agents; save_automation's only those with Trek's tools", () => {
  const tools = coreTools(['claude', 'codex', 'grok'], ['claude', 'codex'])
  const schema = (name) => tools.find((t) => t.name === name).inputSchema
  assert.deepEqual(schema('start_session').properties.provider.enum, ['claude', 'codex', 'grok'])
  assert.deepEqual(schema('save_session_type').properties.llm.properties.provider.enum, ['claude', 'codex', 'grok'])
  assert.deepEqual(schema('save_automation').properties.llm.properties.provider.enum, ['claude', 'codex'])
  assert.deepEqual(tools.map((t) => t.name), MCP_TOOLS.map((t) => t.name))
  assert.equal(coreTools([], []).find((t) => t.name === 'start_session').inputSchema.properties.provider.enum, undefined, 'no agents: no enum')
})

test('coreTools (plugins A1): the built-in agents give the enums and the unknown-provider message of before', async (t) => {
  const agents = builtinAgents().all()
  const tools = coreTools(agents.map((a) => a.id), agents.filter((a) => a.capabilities.mcp).map((a) => a.id))
  const schema = (name) => tools.find((tool) => tool.name === name).inputSchema
  assert.deepEqual(schema('start_session').properties.provider.enum, ['claude', 'codex', 'gemini', 'grok', 'local'])
  assert.deepEqual(schema('save_automation').properties.llm.properties.provider.enum, ['claude', 'codex', 'gemini', 'local'])
  const s = await toolSetup(t)
  await assert.rejects(s.call('start_session', { worktree: 'main', provider: 'nope' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'Unknown provider "nope". Use one of: claude, codex, gemini, grok, local')
})

test('plugins A1b: start_session and save_automation refuse an agent turned off in the project; a run of an automation that has it fails with that message', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('save_automation', { ...MORNING, llm: { provider: 'codex' } })
  s.projects.apply(s.projectId, (d) => { d.settings.plugins = { codex: { enabled: false } } })
  const refused = (e) => e.code === 'BAD_REQUEST' && e.message === 'Codex is turned off for this project'
  await assert.rejects(s.call('start_session', { worktree: 'main', provider: 'codex' }), refused)
  await assert.rejects(s.call('save_automation', { ...MORNING, name: 'Evening', llm: { provider: 'codex' } }), refused)
  // Its own agent, unchanged: still editable (to disable it, say).
  await s.call('save_automation', { automation: created.id, enabled: false })
  await assert.rejects(s.call('run_automation', { automation: created.id }), refused)
  const [listed] = await s.call('list_automations', {})
  assert.deepEqual(listed.history.map((r) => [r.trigger, r.outcome, r.error]), [['manual', 'failed', 'Codex is turned off for this project']])
  assert.equal(s.spawned.length, 0, 'nothing launched')
})

test('plugins A1b: save_automation { enabled: false } on an automation whose agent the server no longer has', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('save_automation', MORNING)
  s.projects.apply(s.projectId, (d) => { d.automations.find((a) => a.id === created.id).llm = { provider: 'gone' } })
  const saved = await s.call('save_automation', { automation: created.id, enabled: false })
  assert.equal(saved.enabled, false)
  assert.deepEqual(s.projects.require(s.projectId).automations[0].llm, { provider: 'gone' })
})

test('task tools: create, read, edit, complete and archive', async (t) => {
  const s = await toolSetup(t)
  const created = await s.call('save_task', { title: 'Fix login', status: 'new' })
  assert.equal(created.title, 'Fix login')
  assert.deepEqual(created.starts, [])
  const edited = await s.call('save_task', { task: 'fix LOGIN', details: 'It 500s on submit.' })
  assert.deepEqual([edited.id, edited.status, edited.details], [created.id, 'new', 'It 500s on submit.'])
  assert.deepEqual((await s.call('list_tasks', {})).map((x) => x.title), ['Fix login'])
  const done = await s.call('complete_task', { task: created.id })
  assert.equal(typeof done.completedAt, 'string')
  assert.deepEqual(await s.call('list_tasks', {}), [])
  assert.deepEqual((await s.call('list_tasks', { filter: 'completed' })).map((x) => x.id), [created.id])
  const reopened = await s.call('complete_task', { task: created.id, completed: false })
  assert.equal('completedAt' in reopened, false)
  await s.call('archive_task', { task: created.id })
  assert.deepEqual((await s.call('list_tasks', { filter: 'archived' })).map((x) => x.id), [created.id])
  assert.equal((await s.call('get_task', { task: created.id })).details, 'It 500s on submit.')
  await assert.rejects(s.call('complete_task', { task: created.id, completed: 'yes' }), (e) => e.code === 'BAD_REQUEST')
})

test('task tools say Tasks is off when the project switched it off', async (t) => {
  const s = await toolSetup(t)
  s.projects.apply(s.projectId, (d) => { d.settings = { ...d.settings, tasksEnabled: false } })
  for (const [name, args] of [['list_tasks', {}], ['get_task', { task: 'x' }], ['save_task', { title: 'x' }], ['complete_task', { task: 'x' }], ['archive_task', { task: 'x' }]]) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'TOOL_ERROR' && /turned off/.test(e.message), name)
  }
})

test('task tools: ambiguous titles, filter all, null flags, and save_task sends the updatedAt it read', async (t) => {
  const s = await toolSetup(t)
  const a = await s.call('save_task', { title: 'Same' })
  const b = await s.call('save_task', { title: 'Same' })
  assert.notEqual(a.id, b.id)
  await assert.rejects(s.call('get_task', { task: 'same' }), (e) => e.code === 'BAD_REQUEST' && e.message.includes(a.id) && e.message.includes(b.id))
  await assert.rejects(s.call('save_task', { task: 'Same', status: 'x' }), (e) => e.code === 'BAD_REQUEST')
  await s.call('complete_task', { task: a.id, completed: null })
  await s.call('archive_task', { task: b.id, archived: null })
  assert.deepEqual((await s.call('list_tasks', { filter: 'all' })).map((x) => x.id), [a.id, b.id])
  assert.deepEqual((await s.call('list_tasks', { filter: 'archived' })).map((x) => x.id), [b.id])
  // A change between the tool's read and its write is a CONFLICT: the tool read `project` first, then the task moved on.
  const c = await s.call('save_task', { title: 'Race' })
  const realApply = s.projects.apply.bind(s.projects)
  let bumped = false
  s.projects.apply = (id, fn) => {
    if (!bumped) {
      bumped = true
      realApply(id, (d) => { const t = d.tasks.find((x) => x.id === c.id); t.updatedAt += 5 })
    }
    return realApply(id, fn)
  }
  await assert.rejects(s.call('save_task', { task: c.id, status: 'late' }), (e) => e.code === 'CONFLICT')
})

// ---- Workflows (W4a) ---------------------------------------------------------------------------------

const wfNode = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const wfEdge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
/** Run by hand, nothing else: runs with or without a worktree */
const HAND = { name: 'Tidy', nodes: [wfNode('t', 'trigger.manual', { allowNoWorktree: true }), wfNode('end', 'logic.end')], edges: [wfEdge('t', 'next', 'end')] }
/** Run by hand on a worktree: asks Ship it? (ship, hold), then sets the Todo tag */
const ASK = {
  name: 'Release',
  nodes: [
    wfNode('t', 'trigger.manual'),
    wfNode('ask', 'decide.request', { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold on' }] }),
    wfNode('tag', 'action.setTag', { tag: 't1' }),
    wfNode('end', 'logic.end')
  ],
  edges: [wfEdge('t', 'next', 'ask'), wfEdge('ask', 'ship', 'tag'), wfEdge('ask', 'hold', 'end'), wfEdge('tag', 'next', 'end')]
}
const NIGHTLY = { name: 'Nightly', nodes: [wfNode('t', 'trigger.schedule', { cron: '0 9 * * *', timeZone: 'UTC' }), wfNode('end', 'logic.end')], edges: [wfEdge('t', 'next', 'end')] }

/** A tool caller over a real workflow engine on a fake env: no agents, no shell; a step's branch write is answered null */
async function workflowSetup(t, { view, ...opts } = {}) {
  let clock = Date.UTC(2026, 11, 4, 9)
  const s = await toolSetup(t, {
    ...opts,
    workflows: ({ projects, history, dir }) => {
      const workflowRuns = new WorkflowRunStore(join(dir, 'workflow-runs'))
      const env = { now: () => (clock += 1000), call: async () => null, startSession: () => 's', sessionStatus: () => undefined, shell: async () => ({}), ...(view ? { workerState: () => 'online' } : {}) }
      return { workflows: new WorkflowEngine({ projects, runs: workflowRuns, history, env, ...(view ? { view: (pid) => view(pid, projects.require(pid)) } : {}) }), workflowRuns }
    }
  })
  /** Saves a workflow (on, no inputs, parallel unless given) through workflow.save; its id */
  const save = async (workflow) => {
    const outcome = await dispatchV2('workflow.save', { projectId: s.projectId, workflow: { enabled: true, inputs: [], settings: { concurrency: 'parallel' }, ...workflow } }, {
      hub: s.hub, projects: s.projects, history: s.history, workflows: s.workflows, workflowRuns: s.workflowRuns, sessions: s.sessions
    })
    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    return outcome.result.id
  }
  const [main] = await s.call('list_worktrees', {})
  /** Starts a run as a window would; it has settled (ended, or waiting) when this returns */
  const start = async (workflowId, { worktree = false, inputs = {} } = {}) => {
    const run = s.workflows.start(s.projectId, workflowId, { subject: worktree ? { repositoryId: main.repoId, worktreeId: main.worktree } : null, inputs, by: 'user' })
    return s.workflows.settled(s.projectId, run.id)
  }
  return { ...s, save, start, main }
}

test('list_workflows: trigger, runnable (Run by hand, on, no problems), problems, inputs and lastRun', async (t) => {
  const s = await workflowSetup(t)
  assert.deepEqual(await s.call('list_workflows', {}), [])
  const tidy = await s.save({ ...HAND, description: 'Clean up', inputs: [{ key: 'version', label: 'Version', type: 'string', required: true }, { key: 'size', label: 'Size', type: 'enum', options: ['s', 'm'], required: false }] })
  const off = await s.save({ ...HAND, name: 'Off', enabled: false })
  const broken = await s.save({ ...HAND, name: 'Broken', edges: [] })
  const nightly = await s.save(NIGHTLY)
  await s.start(tidy, { inputs: { version: '1.2' } })
  const listed = Object.fromEntries((await s.call('list_workflows', {})).map((w) => [w.id, w]))
  const lastRun = s.projects.require(s.projectId).workflows.find((w) => w.id === tidy).lastRun
  assert.deepEqual(listed[tidy], {
    id: tidy, name: 'Tidy', description: 'Clean up', enabled: true, trigger: 'manual', runnable: true,
    inputs: [{ name: 'version', label: 'Version', type: 'string', required: true }, { name: 'size', label: 'Size', type: 'enum', required: false, values: ['s', 'm'] }],
    lastRun: { id: lastRun.id, status: 'succeeded', startedAt: new Date(lastRun.startedAt).toISOString() }
  })
  assert.deepEqual([listed[off].runnable, listed[off].enabled, listed[off].problems, listed[off].lastRun], [false, false, undefined, null], 'disabled')
  assert.deepEqual([listed[broken].runnable, listed[broken].enabled], [false, false], 'stored disabled for its problems')
  assert.ok(listed[broken].problems.length >= 1 && listed[broken].problems.length <= 5, JSON.stringify(listed[broken].problems))
  assert.ok(listed[broken].problems.every((p) => typeof p === 'string'))
  assert.deepEqual([listed[nightly].trigger, listed[nightly].runnable, listed[nightly].description], ['schedule', false, ''], 'an event trigger is not runnable over MCP')
})

test('list_workflows: at most five problems', async (t) => {
  const s = await workflowSetup(t)
  // Six unconnected Ifs with no condition: well over five problems
  const ifs = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => wfNode(id, 'logic.if'))
  await s.save({ ...HAND, name: 'Messy', nodes: [...HAND.nodes, ...ifs] })
  const [messy] = await s.call('list_workflows', {})
  assert.equal(messy.problems.length, 5)
})

test('workflow tools take an id or a name (case-insensitive); a shared name is BAD_REQUEST, an unknown one NOT_FOUND', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  await s.start(tidy)
  assert.equal((await s.call('list_workflow_runs', { workflow: tidy })).length, 1)
  assert.equal((await s.call('list_workflow_runs', { workflow: '  tIDY ' })).length, 1)
  await assert.rejects(s.call('list_workflow_runs', { workflow: 'Nope' }), (e) => e.code === 'NOT_FOUND' && /No workflow "Nope" in this project; it has: Tidy/.test(e.message))
  const twin = await s.save(HAND)
  await assert.rejects(s.call('list_workflow_runs', { workflow: 'tidy' }), (e) => e.code === 'BAD_REQUEST' && e.message.includes(tidy) && e.message.includes(twin))
  await assert.rejects(s.call('list_workflow_runs', { workflow: 7 }), (e) => e.code === 'BAD_REQUEST' && /workflow is required/.test(e.message))
})

test('list_workflow_runs: newest first, one workflow or all, limit 1 to 100 (default 20); a waiting run says its question', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  const release = await s.save(ASK)
  for (let i = 0; i < 21; i++) await s.start(tidy)
  const waiting = await s.start(release, { worktree: true })
  assert.equal(waiting.status, 'waiting')
  const all = await s.call('list_workflow_runs', {})
  assert.equal(all.length, 20)
  assert.deepEqual(all[0], {
    id: waiting.id, workflowId: release, workflowName: 'Release', status: 'waiting', trigger: { kind: 'manual', by: 'user', test: false },
    subject: { worktreeId: s.main.worktree, branch: 'main' }, startedAt: new Date(waiting.startedAt).toISOString(), waiting: 'Ship it?'
  })
  const [newestTidy] = await s.call('list_workflow_runs', { workflow: 'Tidy', limit: 1 })
  assert.deepEqual([newestTidy.workflowName, newestTidy.status, newestTidy.subject, typeof newestTidy.endedAt], ['Tidy', 'succeeded', null, 'string'])
  assert.equal((await s.call('list_workflow_runs', { workflow: 'Tidy', limit: 100 })).length, 21)
  for (const limit of [0, 101, 1.5, '5']) {
    await assert.rejects(s.call('list_workflow_runs', { limit }), (e) => e.code === 'BAD_REQUEST' && /limit must be a whole number from 1 to 100/.test(e.message), String(limit))
  }
})

test('get_workflow_run: steps with labels and ISO times, and the decision it waits on', async (t) => {
  const s = await workflowSetup(t)
  const release = await s.save(ASK)
  const run = await s.start(release, { worktree: true })
  const got = await s.call('get_workflow_run', { runId: run.id })
  assert.deepEqual(got.decision, { question: 'Ship it?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold on' }], nodeId: 'ask', step: 1 })
  assert.deepEqual([got.status, got.waiting, got.inputs, got.truncatedSteps], ['waiting', 'Ship it?', {}, undefined])
  assert.deepEqual(got.steps.map((x) => [x.index, x.nodeId, x.kind, x.label, x.status]), [[0, 't', 'trigger.manual', 'Run by hand', 'succeeded'], [1, 'ask', 'decide.request', 'Request decision', 'waiting']])
  assert.deepEqual([got.steps[0].port, got.steps[0].startedAt, got.steps[1].inputs], ['next', new Date(run.steps[0].startedAt).toISOString(), { question: 'Ship it?' }])
  await assert.rejects(s.call('get_workflow_run', {}), (e) => e.code === 'BAD_REQUEST' && /runId is required/.test(e.message))
  await assert.rejects(s.call('get_workflow_run', { runId: 'nope' }), (e) => e.code === 'NOT_FOUND')
})

test("get_workflow_run cuts long texts and lists the last 100 steps; another project's run is NOT_FOUND", async (t) => {
  const s = await workflowSetup(t)
  const steps = Array.from({ length: 150 }, (_, i) => ({ nodeId: `n${i}`, kind: 'logic.wait', status: 'succeeded', port: 'next', startedAt: 1000 + i, endedAt: 1001 + i }))
  steps[149] = { ...steps[149], kind: 'action.shell', outputs: { text: 'x'.repeat(4500), exitCode: 0, nested: { list: ['y'.repeat(4001), 'short'] } }, inputs: { command: 'c'.repeat(4000) } }
  const run = {
    id: 'big', projectId: s.projectId, workflowId: 'w', workflowName: 'Big', workflowVersion: 1, snapshot: { inputs: [], nodes: [], edges: [] },
    subject: null, concurrencyKey: null, inputs: { notes: 'n'.repeat(4005) }, trigger: { kind: 'manual', by: 'user', test: false },
    status: 'succeeded', steps, startedAt: 1000, updatedAt: 2000, endedAt: 2000
  }
  s.workflowRuns.save(run)
  s.workflowRuns.save({ ...run, id: 'theirs', projectId: 'another-project' })
  const got = await s.call('get_workflow_run', { runId: 'big' })
  assert.deepEqual([got.steps.length, got.truncatedSteps, got.steps[0].index, got.steps[0].nodeId, got.steps.at(-1).index], [100, 50, 50, 'n50', 149])
  assert.deepEqual(got.steps.at(-1).outputs, { text: `${'x'.repeat(4000)}… (cut: 500 characters)`, exitCode: 0, nested: { list: [`${'y'.repeat(4000)}… (cut: 1 character)`, 'short'] } })
  assert.equal(got.steps.at(-1).inputs.command, 'c'.repeat(4000), 'exactly 4000 is kept whole')
  assert.equal(got.inputs.notes, `${'n'.repeat(4000)}… (cut: 5 characters)`)
  assert.equal(s.workflowRuns.get(s.projectId, 'big').steps.length, 150, 'the stored run keeps everything')
  await assert.rejects(s.call('get_workflow_run', { runId: 'theirs' }), (e) => e.code === 'NOT_FOUND')
})

/** A stored run of the given steps, for get_workflow_run's caps */
const storedRun = (projectId, id, steps, extra = {}) => ({
  id, projectId, workflowId: 'w', workflowName: 'Big', workflowVersion: 1, snapshot: { inputs: [], nodes: [], edges: [] },
  subject: null, concurrencyKey: null, inputs: {}, trigger: { kind: 'manual', by: 'user', test: false },
  status: 'succeeded', steps, startedAt: 1000, updatedAt: 2000, endedAt: 2000, ...extra
})

test('get_workflow_run (2c-1): a step on a worker says which, and that it is offline', async (t) => {
  const s = await workflowSetup(t)
  s.workflowRuns.save(storedRun(s.projectId, 'r9', [{ nodeId: 'a', kind: 'action.startAgent', status: 'waiting', sessionId: 'k1', server: { id: 'wk1', name: 'mac-mini' }, offline: true, startedAt: 1000 }], { status: 'waiting', endedAt: undefined }))
  const out = await s.call('get_workflow_run', { runId: 'r9' })
  assert.deepEqual([out.steps[0].server, out.steps[0].offline], ['mac-mini', true])
})

test('get_workflow_run: a step that read its ticket or PR says when, as ISO times (W5)', async (t) => {
  const s = await workflowSetup(t)
  const steps = [
    { nodeId: 'a', kind: 'logic.if', status: 'succeeded', port: 'true', startedAt: 1000, endedAt: 1001, reads: { ticket: 1000, pr: 1000 } },
    { nodeId: 'b', kind: 'logic.if', status: 'succeeded', port: 'true', startedAt: 2000, endedAt: 2001, reads: { pr: 1000 } },
    { nodeId: 'c', kind: 'logic.if', status: 'succeeded', port: 'true', startedAt: 3000, endedAt: 3001 }
  ]
  s.workflowRuns.save(storedRun(s.projectId, 'reads', steps))
  const got = await s.call('get_workflow_run', { runId: 'reads' })
  const at = new Date(1000).toISOString()
  assert.deepEqual(got.steps.map((x) => x.reads), [{ ticket: at, pr: at }, { pr: at }, undefined])
})

test('get_workflow_run keeps its steps under about 100 000 characters of JSON: the newest, the older ones counted in truncatedSteps', async (t) => {
  const s = await workflowSetup(t)
  // 60 Shell steps, each with about 3 x 4000 characters of output: far past the budget though under 100 steps
  const steps = Array.from({ length: 60 }, (_, i) => ({
    nodeId: `sh${i}`, kind: 'action.shell', status: 'succeeded', port: 'next', startedAt: 1000 + i, endedAt: 1001 + i,
    inputs: { command: 'make' }, outputs: { stdout: 'o'.repeat(9000), stderr: 'e'.repeat(4000), exitCode: 0 }
  }))
  s.workflowRuns.save(storedRun(s.projectId, 'shells', steps))
  const got = await s.call('get_workflow_run', { runId: 'shells' })
  assert.ok(JSON.stringify(got.steps).length <= 100_000, String(JSON.stringify(got.steps).length))
  assert.ok(got.steps.length >= 10 && got.steps.length < 60, String(got.steps.length))
  assert.equal(got.truncatedSteps, 60 - got.steps.length)
  assert.deepEqual([got.steps[0].index, got.steps.at(-1).index, got.steps.at(-1).nodeId], [60 - got.steps.length, 59, 'sh59'], 'the newest are kept, with their real index')
  // One step too big for the budget on its own keeps its record, not its outputs
  const huge = { nodeId: 'huge', kind: 'action.shell', status: 'succeeded', startedAt: 1, outputs: { lines: Array.from({ length: 100 }, () => 'z'.repeat(4000)) } }
  s.workflowRuns.save(storedRun(s.projectId, 'huge', [huge]))
  const [one] = (await s.call('get_workflow_run', { runId: 'huge' })).steps
  assert.deepEqual([one.nodeId, one.outputs], ['huge', '… (cut: too large)'])
})

test('get_workflow_run cuts deep nesting, long lists and long errors; a run says who started, cancelled and answered it', async (t) => {
  const s = await workflowSetup(t)
  let deep = 'bottom'
  for (let i = 0; i < 12; i++) deep = { down: deep }
  const step = {
    nodeId: 'ask', kind: 'decide.request', status: 'failed', startedAt: 1, error: 'E'.repeat(4002),
    outputs: { deep, list: Array.from({ length: 105 }, (_, i) => i), wide: Object.fromEntries(Array.from({ length: 102 }, (_, i) => [`k${i}`, i])) },
    answeredBy: { kind: 'mcp', terminalId: 'term-1', sessionTitle: 'Fix login', reason: 'tests pass' }
  }
  s.workflowRuns.save(storedRun(s.projectId, 'odd', [step], {
    status: 'cancelled', error: 'R'.repeat(4001), startedBy: { terminalId: 'term-2', sessionTitle: 'Planner', reason: 'nightly' }, cancelledBy: { reason: 'superseded' }
  }))
  const got = await s.call('get_workflow_run', { runId: 'odd' })
  const [x] = got.steps
  let at = x.outputs.deep
  for (let i = 0; i < 6; i++) at = at.down
  assert.equal(at.down, '… (cut: nested)', 'eight levels kept, the outputs object the first')
  assert.deepEqual([x.outputs.list.length, x.outputs.list[99], x.outputs.list[100]], [101, 99, '… (5 more)'])
  assert.deepEqual([Object.keys(x.outputs.wide).length, x.outputs.wide['…']], [101, '(2 more)'])
  assert.equal(x.error, `${'E'.repeat(4000)}… (cut: 2 characters)`)
  assert.equal(got.error, `${'R'.repeat(4000)}… (cut: 1 character)`)
  assert.deepEqual(x.answeredBy, { kind: 'mcp', terminalId: 'term-1', sessionTitle: 'Fix login', reason: 'tests pass' })
  assert.deepEqual([got.startedBy, got.cancelledBy], [{ terminalId: 'term-2', sessionTitle: 'Planner', reason: 'nightly' }, { reason: 'superseded' }])
  const [listed] = await s.call('list_workflow_runs', {})
  assert.equal(listed.error, got.error, 'the run list cuts the error too')
  assert.equal(listed.startedBy, undefined, 'who acted is get_workflow_run only')
})

test("read_terminal and wait_for_sessions say they take a workflow run's agent session", () => {
  for (const name of ['read_terminal', 'wait_for_sessions']) {
    assert.match(MCP_TOOLS.find((x) => x.name === name).description, /a workflow run's agent session \(a step's sessionId in get_workflow_run\)/, name)
  }
})

test("a workflow's agent session in the Global panel can be followed like an automation's: read_terminal and wait_for_sessions take it", async (t) => {
  const s = await workflowSetup(t)
  s.projects.apply(s.projectId, (d) => {
    d.globalSessions.push({ id: 'wf-agent', title: 'Review', llm: { provider: 'claude' }, queue: [], status: 'exited', context: { kind: 'workflow', workflowId: 'w', runId: 'r', nodeId: 'a' } })
  })
  assert.deepEqual((await s.call('wait_for_sessions', { terminalIds: ['wf-agent'], timeoutSeconds: 1 })).sessions, [{ terminalId: 'wf-agent', status: 'exited' }])
  await assert.rejects(s.call('read_terminal', { terminalId: 'wf-agent' }), (e) => e.code === 'BAD_REQUEST' && /not running/.test(e.message), 'past the Global refusal')
  await assert.rejects(s.call('send_prompt', { terminalId: 'wf-agent', text: 'hi' }), /the Global session can't be targeted by tools/)
})

test('the workflow read tools say so on a server without workflows', async (t) => {
  const s = await toolSetup(t)
  for (const [name, args] of [['list_workflows', {}], ['list_workflow_runs', {}], ['get_workflow_run', { runId: 'r' }]]) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'TOOL_ERROR' && e.message === 'this server runs no workflows', name)
  }
})

test('get_workflow_run: a Start agents step lists its findings; Work through findings its progress (W7b)', async (t) => {
  const s = await workflowSetup(t)
  const steps = [
    { nodeId: 'team', kind: 'action.startAgents', status: 'succeeded', port: 'next', outputs: { agents: { luffy: { sessionId: 's1', status: 'done' } } }, startedAt: 1000, endedAt: 1001 },
    { nodeId: 'fix', kind: 'action.workFindings', status: 'succeeded', port: 'next', outputs: { done: 1, total: 1, sessionId: 's4' }, progress: { index: 1, total: 1 }, startedAt: 1002, endedAt: 1003 },
    { nodeId: 'quiet', kind: 'action.startAgent', status: 'succeeded', port: 'next', sessionId: 's5', outputs: { sessionId: 's5', status: 'done' }, startedAt: 1004, endedAt: 1005 }
  ]
  const findings = [{ id: 'f1', nodeId: 'team', pass: 0, sessionId: 's1', agent: 'luffy', severity: 'critical', title: 'SQL injection', file: 'a.ts', line: 3, at: 1000 }]
  s.workflowRuns.save(storedRun(s.projectId, 'found', steps, { findings }))
  const got = await s.call('get_workflow_run', { runId: 'found' })
  assert.deepEqual(got.steps[0].findings, { critical: 1, important: 0, minor: 0, total: 1, items: [{ severity: 'critical', title: 'SQL injection', detail: '', file: 'a.ts', line: 3, agent: 'luffy' }] })
  assert.deepEqual(got.steps[1].progress, { index: 1, total: 1 })
  assert.equal(Object.hasOwn(got.steps[2], 'findings'), false, 'none: left out')
  // The worked list's ids, as stored
  steps[1].progress = { index: 1, total: 1, ids: ['f1'] }
  s.workflowRuns.save(storedRun(s.projectId, 'found2', steps, { findings }))
  assert.deepEqual((await s.call('get_workflow_run', { runId: 'found2' })).steps[1].progress, { index: 1, total: 1, ids: ['f1'] })
})

/** A session a run's Start agent step started: its context names the run (as env.startSession sets it) */
const runSession = (s, { workflowId, runId, id = 'wf-agent' }) => s.projects.apply(s.projectId, (d) => {
  d.repositories[0].worktrees[0].sessions.push({ id, title: 'Release agent', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'workflow', workflowId, runId, nodeId: 'a' } })
})
/** A plain agent session in the main worktree */
const fixLogin = (s) => s.projects.apply(s.projectId, (d) => {
  d.repositories[0].worktrees[0].sessions.push({ id: 'term-1', title: 'Fix login', llm: { provider: 'claude' }, queue: [], status: 'idle' })
})

test('report_finding: a session a run started records a finding on its run: {recorded, id}', async (t) => {
  const s = await workflowSetup(t)
  s.workflowRuns.save(storedRun(s.projectId, 'live', [
    { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1000, endedAt: 1000 },
    { nodeId: 'a', kind: 'action.startAgent', status: 'waiting', sessionId: 'wf-agent', inputs: { prompt: 'Review', title: 'Release review' }, startedAt: 1000 }
  ], { status: 'waiting', endedAt: undefined }))
  runSession(s, { workflowId: 'w', runId: 'live' })
  assert.deepEqual(await s.call('report_finding', { terminalId: 'wf-agent', severity: 'critical', title: 'SQL injection', file: 'src/login.ts', line: 42 }), { recorded: true, id: 'f1' })
  const [found] = s.workflowRuns.get(s.projectId, 'live').findings
  assert.deepEqual([found.nodeId, found.pass, found.sessionId, found.agent, found.severity, found.title, found.file, found.line], ['a', 1, 'wf-agent', 'Release review', 'critical', 'SQL injection', 'src/login.ts', 42])
})

test('report_finding refuses a run that already has 200 findings', async (t) => {
  const s = await workflowSetup(t)
  const findings = Array.from({ length: 200 }, (_, i) => ({ id: `f${i + 1}`, nodeId: 'a', pass: 1, sessionId: 'wf-agent', agent: 'a', severity: 'minor', title: `t${i}`, at: 1000 }))
  s.workflowRuns.save(storedRun(s.projectId, 'live', [
    { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1000, endedAt: 1000 },
    { nodeId: 'a', kind: 'action.startAgent', status: 'waiting', sessionId: 'wf-agent', startedAt: 1000 }
  ], { status: 'waiting', endedAt: undefined, findings }))
  runSession(s, { workflowId: 'w', runId: 'live' })
  await assert.rejects(s.call('report_finding', { terminalId: 'wf-agent', severity: 'minor', title: 'T' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'this run already has 200 findings')
  assert.equal(s.workflowRuns.get(s.projectId, 'live').findings.length, 200)
})

test('report_finding refuses: a session no workflow started, an ended run, bad arguments, a session its step has no record of', async (t) => {
  const s = await workflowSetup(t)
  const refused = (args, re) => assert.rejects(s.call('report_finding', args), (e) => e.code === 'BAD_REQUEST' && re.test(e.message))
  fixLogin(s)
  await refused({ terminalId: 'term-1', severity: 'minor', title: 'T' }, /^this session wasn't started by a workflow, so there's no run to report to$/)
  s.workflowRuns.save(storedRun(s.projectId, 'done', []))
  runSession(s, { workflowId: 'w', runId: 'done' })
  await refused({ terminalId: 'wf-agent', severity: 'minor', title: 'T' }, /^the run that started this session has ended$/)
  s.workflowRuns.save(storedRun(s.projectId, 'live', [], { status: 'running', endedAt: undefined }))
  runSession(s, { workflowId: 'w', runId: 'live', id: 'wf-2' })
  await refused({ terminalId: 'wf-2', severity: 'urgent', title: 'T' }, /^severity must be critical, important or minor$/)
  await refused({ terminalId: 'wf-2', severity: 'minor', title: 'x'.repeat(201) }, /^title is longer than 200 characters$/)
  await refused({ terminalId: 'wf-2', severity: 'minor', title: 'T', line: 0 }, /^line must be a whole number from 1$/)
  await refused({ terminalId: 'wf-2', severity: 'minor', title: 'T' }, /^this session's step has no record in its run/)
})

/** 2c-1: the merged view with a worker row whose session `kw-agent` a run started (it has no context: the worker never gets one) */
const withWorkerSession = (pid, project) => ({
  ...project,
  workers: [{ id: 'wk1', url: 'ws://mac:1/', name: 'mac-mini', accepting: true }],
  repositories: project.repositories.map((r, i) => (i > 0 ? r : { ...r, worktrees: [...r.worktrees, { id: 'kw', name: 'k', path: '/mac/k', branch: 'feat/mac', isMain: false, loaded: true, sessions: [{ id: 'kw-agent', title: 'Mac agent', llm: { provider: 'claude' }, queue: [], status: 'working', ptyId: 'w1:p1' }], server: { id: 'wk1', name: 'mac-mini' } }] }))
})
/** 2c-1: a waiting run whose Start agent step started `kw-agent` on the worker */
const workerRun = (s) => s.workflowRuns.save(storedRun(s.projectId, 'live', [
  { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1000, endedAt: 1000 },
  { nodeId: 'a', kind: 'action.startAgent', status: 'waiting', sessionId: 'kw-agent', server: { id: 'wk1', name: 'mac-mini' }, startedAt: 1000 }
], { status: 'waiting', endedAt: undefined, workerSessions: { 'kw-agent': { nodeId: 'a', workerId: 'wk1', name: 'mac-mini' } } }))

test('report_finding (2c-1): a worker session a run started records on its run, through run.workerSessions', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerSession })
  workerRun(s)
  assert.deepEqual(await s.call('report_finding', { terminalId: 'kw-agent', severity: 'important', title: 'Flaky test' }), { recorded: true, id: 'f1' })
  assert.equal(s.workflowRuns.get(s.projectId, 'live').findings[0].sessionId, 'kw-agent')
})

test('report_finding (2c-1): a worker session no run started is refused as on home', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerSession })
  await assert.rejects(s.call('report_finding', { terminalId: 'kw-agent', severity: 'minor', title: 'T' }), (e) => e.code === 'BAD_REQUEST' && /wasn't started by a workflow/.test(e.message))
})

test('request_decision (2c-1): a worker session\'s decision is set on the worker, through the hub', async (t) => {
  const routed = []
  const route = (method, params) => { routed.push([method, params]); return method === 'session.requestDecision' ? Promise.resolve({ ok: true, result: null }) : undefined }
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  assert.deepEqual(await s.call('request_decision', { terminalId: 'kw-agent', question: 'Ship it?' }), { notified: true })
  assert.deepEqual(routed, [['session.requestDecision', { projectId: s.projectId, sessionId: 'kw-agent', question: 'Ship it?' }]])
})

test('request_decision (2c-1): an older worker\'s refusal is the tool\'s error', async (t) => {
  const route = () => ({ ok: false, error: { code: 'BAD_REQUEST', message: 'mac-mini needs an update to ask for decisions' } })
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  await assert.rejects(s.call('request_decision', { terminalId: 'kw-agent', question: 'Ship it?' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'mac-mini needs an update to ask for decisions')
})

test('the own-run guards (2c-1): a run\'s worker session can\'t cancel or answer its own run', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerSession })
  workerRun(s)
  await assert.rejects(s.call('cancel_workflow_run', { runId: 'live', terminalId: 'kw-agent' }), (e) => e.code === 'CONFLICT' && e.message === "this session belongs to that run: it can't cancel it")
  await assert.rejects(s.call('answer_workflow_decision', { runId: 'live', option: 'ship', terminalId: 'kw-agent' }), (e) => e.code === 'CONFLICT' && e.message === "this session belongs to that run: it can't answer it")
})

test('mcpCaller (2c-1): a worker session\'s run is its startedBy.runId, from run.workerSessions', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerSession })
  workerRun(s)
  const tidy = await s.save(HAND)
  const ran = await s.call('run_workflow', { workflow: tidy, terminalId: 'kw-agent' })
  assert.equal(s.workflowRuns.get(s.projectId, ran.runId).startedBy.runId, 'live')
})

test('run_workflow: the worktree by id or branch, or none; inputs as given; startedBy and the history name the session and reason', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save({ ...HAND, inputs: [{ key: 'version', label: 'Version', type: 'string', required: true }] })
  fixLogin(s)
  const ran = await s.call('run_workflow', { workflow: 'tidy', worktreeId: s.main.worktree, inputs: { version: '1.2' }, terminalId: 'term-1', reason: '  ship 1.2  ' })
  assert.deepEqual(Object.keys(ran).sort(), ['runId', 'status'])
  assert.equal(ran.status, 'running')
  const run = await s.workflows.settled(s.projectId, ran.runId)
  assert.deepEqual([run.status, run.trigger, run.subject.worktreeId, run.inputs, run.startedBy], [
    'succeeded', { kind: 'manual', by: 'mcp', test: false }, s.main.worktree, { version: '1.2' }, { terminalId: 'term-1', sessionTitle: 'Fix login', reason: 'ship 1.2' }
  ])
  const entry = s.history.feed(s.projectId, { types: ['workflow'] }).events.find((e) => e.kind === 'workflow.run')
  assert.deepEqual([entry.actor, entry.reason], [{ kind: 'mcp', terminalId: 'term-1', sessionTitle: 'Fix login' }, 'ship 1.2'])
  const byBranch = await s.call('run_workflow', { workflow: tidy, worktreeId: 'main', inputs: { version: '1' } })
  assert.equal((await s.workflows.settled(s.projectId, byBranch.runId)).subject.worktreeId, s.main.worktree)
  const none = await s.call('run_workflow', { workflow: tidy, inputs: { version: '1' } })
  const bare = await s.workflows.settled(s.projectId, none.runId)
  assert.deepEqual([bare.subject, bare.startedBy], [null, {}])
  // The engine's own refusals come through as they are
  await assert.rejects(s.call('run_workflow', { workflow: tidy }), (e) => e.code === 'BAD_REQUEST' && e.message === 'input version is required')
  await assert.rejects(s.call('run_workflow', { workflow: tidy, inputs: 'x' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'inputs must be an object')
  await assert.rejects(s.call('run_workflow', { workflow: tidy, worktreeId: 'nope', inputs: { version: '1' } }), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(s.call('run_workflow', { workflow: tidy, inputs: { version: '1' }, reason: 5 }), (e) => e.code === 'BAD_REQUEST' && /reason must be a string/.test(e.message))
  const release = await s.save(ASK)
  await assert.rejects(s.call('run_workflow', { workflow: release }), (e) => e.code === 'BAD_REQUEST' && e.message === 'choose a worktree')
})

test('run_workflow runs Run by hand workflows only; disabled and broken ones are refused by the engine', async (t) => {
  const s = await workflowSetup(t)
  await s.save(NIGHTLY)
  await s.save({ name: 'On PRs', nodes: [wfNode('t', 'trigger.pr', { events: ['merged'] }), wfNode('end', 'logic.end')], edges: [wfEdge('t', 'next', 'end')] })
  await s.save({ ...HAND, name: 'Off', enabled: false })
  await s.save({ ...HAND, name: 'Broken', edges: [] })
  await assert.rejects(s.call('run_workflow', { workflow: 'Nightly' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'Nightly starts on a schedule; run it from Trek to test it')
  await assert.rejects(s.call('run_workflow', { workflow: 'On PRs', worktreeId: s.main.worktree }), (e) => e.code === 'BAD_REQUEST' && e.message === 'On PRs starts on a PR event; run it from Trek to test it')
  await assert.rejects(s.call('run_workflow', { workflow: 'Off' }), (e) => e.code === 'BAD_REQUEST' && e.message === 'the workflow is disabled')
  await assert.rejects(s.call('run_workflow', { workflow: 'Broken' }), (e) => e.code === 'BAD_REQUEST' && /^the workflow has problems: /.test(e.message))
  assert.deepEqual(await s.call('list_workflow_runs', {}), [], 'nothing started')
})

test("run_workflow refuses a run's session starting its own workflow; another workflow, or another session, runs it", async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  const other = await s.save({ ...HAND, name: 'Other' })
  runSession(s, { workflowId: tidy, runId: 'r-own' })
  await assert.rejects(s.call('run_workflow', { workflow: 'Tidy', terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && e.message === "Tidy can't start itself: this session is one of its runs")
  assert.deepEqual(await s.call('list_workflow_runs', {}), [], 'nothing started')
  const theirs = await s.call('run_workflow', { workflow: other, terminalId: 'wf-agent' })
  assert.equal((await s.workflows.settled(s.projectId, theirs.runId)).status, 'succeeded', 'another workflow')
  const someone = await s.call('run_workflow', { workflow: tidy, terminalId: 'someone-else' })
  assert.equal((await s.workflows.settled(s.projectId, someone.runId)).status, 'succeeded', 'an unknown terminalId is ignored')
  const nobody = await s.call('run_workflow', { workflow: tidy })
  assert.equal((await s.workflows.settled(s.projectId, nobody.runId)).status, 'succeeded', 'no terminalId: no guard')
  await assert.rejects(s.call('run_workflow', { workflow: tidy, terminalId: 7 }), (e) => e.code === 'BAD_REQUEST' && /terminalId must be a string/.test(e.message))
})

test('answer_workflow_decision: an option by key or label; the run goes on; answeredBy names the session; a run not waiting is CONFLICT', async (t) => {
  const s = await workflowSetup(t)
  await s.save(ASK)
  fixLogin(s)
  const first = await s.call('run_workflow', { workflow: 'Release', worktreeId: s.main.worktree })
  await s.workflows.settled(s.projectId, first.runId)
  await assert.rejects(s.call('answer_workflow_decision', { runId: first.runId, option: 'maybe' }), (e) => e.code === 'BAD_REQUEST' && e.message === '"maybe" isn\'t one of the options: ship (Ship it), hold (Hold on)')
  await assert.rejects(s.call('answer_workflow_decision', { runId: first.runId }), (e) => e.code === 'BAD_REQUEST' && /option is required/.test(e.message))
  assert.deepEqual(await s.call('answer_workflow_decision', { runId: first.runId, option: '  SHIP IT ', terminalId: 'term-1', reason: 'tests pass' }), { answered: 'ship' })
  const done = await s.workflows.settled(s.projectId, first.runId)
  assert.deepEqual([done.status, done.steps.map((x) => x.nodeId), done.steps[1].outputs, done.steps[1].answeredBy], [
    'succeeded', ['t', 'ask', 'tag', 'end'], { answer: 'ship', answeredBy: 'mcp' }, { kind: 'mcp', terminalId: 'term-1', sessionTitle: 'Fix login', reason: 'tests pass' }
  ])
  await assert.rejects(s.call('answer_workflow_decision', { runId: first.runId, option: 'ship' }), (e) => e.code === 'CONFLICT' && e.message === `run ${first.runId} isn't waiting on a decision`)
  const second = await s.call('run_workflow', { workflow: 'Release', worktreeId: s.main.worktree })
  await s.workflows.settled(s.projectId, second.runId)
  assert.deepEqual(await s.call('answer_workflow_decision', { runId: second.runId, option: 'hold' }), { answered: 'hold' })
  const held = await s.workflows.settled(s.projectId, second.runId)
  assert.deepEqual([held.steps.map((x) => x.nodeId), held.steps[1].answeredBy], [['t', 'ask', 'end'], { kind: 'mcp' }])
  await assert.rejects(s.call('answer_workflow_decision', { runId: 'nope', option: 'ship' }), (e) => e.code === 'NOT_FOUND')
})

test("cancel_workflow_run and answer_workflow_decision refuse a session of that run; another run, or another session, is allowed; cancelledBy is kept", async (t) => {
  const s = await workflowSetup(t)
  const release = await s.save(ASK)
  const mine = await s.call('run_workflow', { workflow: release, worktreeId: s.main.worktree })
  const theirs = await s.call('run_workflow', { workflow: release, worktreeId: s.main.worktree })
  await s.workflows.settled(s.projectId, mine.runId)
  await s.workflows.settled(s.projectId, theirs.runId)
  runSession(s, { workflowId: release, runId: mine.runId })
  await assert.rejects(s.call('cancel_workflow_run', { runId: mine.runId, terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && e.message === "this session belongs to that run: it can't cancel it")
  await assert.rejects(s.call('answer_workflow_decision', { runId: mine.runId, option: 'ship', terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && e.message === "this session belongs to that run: it can't answer it")
  assert.equal((await s.call('get_workflow_run', { runId: mine.runId })).status, 'waiting', 'neither went through')
  assert.deepEqual(await s.call('answer_workflow_decision', { runId: theirs.runId, option: 'hold', terminalId: 'wf-agent' }), { answered: 'hold' })
  assert.deepEqual((await s.workflows.settled(s.projectId, theirs.runId)).steps[1].answeredBy, { kind: 'mcp', terminalId: 'wf-agent', sessionTitle: 'Release agent', runId: mine.runId }, 'runId: the run the session belongs to')
  assert.deepEqual(await s.call('cancel_workflow_run', { runId: mine.runId, terminalId: 'someone-else', reason: 'superseded' }), { cancelled: mine.runId })
  const cancelled = s.workflowRuns.get(s.projectId, mine.runId)
  assert.deepEqual([cancelled.status, cancelled.cancelledBy, cancelled.steps[1].status], ['cancelled', { reason: 'superseded' }, 'cancelled'])
  await assert.rejects(s.call('cancel_workflow_run', { runId: mine.runId }), (e) => e.code === 'BAD_REQUEST' && e.message === 'the run already cancelled')
  await assert.rejects(s.call('cancel_workflow_run', {}), (e) => e.code === 'BAD_REQUEST' && /runId is required/.test(e.message))
  await assert.rejects(s.call('cancel_workflow_run', { runId: 'nope' }), (e) => e.code === 'NOT_FOUND')
})

test('run handling tools: pause, resume, complete/fail/retry a step, rerun from a step; a session of the run is refused', async (t) => {
  const s = await workflowSetup(t)
  const release = await s.save(ASK)
  fixLogin(s)
  const mine = await s.call('run_workflow', { workflow: release, worktreeId: s.main.worktree })
  await s.workflows.settled(s.projectId, mine.runId)
  runSession(s, { workflowId: release, runId: mine.runId })
  for (const [name, args, verb] of [['pause_workflow_run', {}, 'pause'], ['resume_workflow_run', {}, 'resume'], ['complete_workflow_step', { step: 1 }, 'complete a step of'], ['fail_workflow_step', { step: 1 }, 'fail a step of'], ['retry_workflow_step', { step: 1 }, 'retry a step of'], ['rerun_workflow_from_step', { step: 1 }, 'rerun']]) {
    await assert.rejects(s.call(name, { runId: mine.runId, terminalId: 'wf-agent', ...args }), (e) => e.code === 'CONFLICT' && e.message === `this session belongs to that run: it can't ${verb} it`, name)
  }
  assert.equal((await s.call('get_workflow_run', { runId: mine.runId })).status, 'waiting', 'none went through')
  assert.deepEqual(await s.call('pause_workflow_run', { runId: mine.runId, terminalId: 'someone-else', reason: 'checking' }), { paused: mine.runId })
  const { at, ...paused } = (await s.call('get_workflow_run', { runId: mine.runId })).paused
  assert.deepEqual([paused, typeof at], [{ by: 'mcp', reason: 'checking' }, 'string'], 'an unknown terminalId is left out')
  assert.equal((await s.call('list_workflow_runs', {})).find((x) => x.id === mine.runId).paused, true)
  assert.deepEqual(await s.call('resume_workflow_run', { runId: mine.runId }), { resumed: mine.runId })
  assert.equal((await s.call('list_workflow_runs', {})).find((x) => x.id === mine.runId).paused, undefined)
  assert.equal((await s.call('get_workflow_run', { runId: mine.runId })).paused, undefined)
  assert.deepEqual((await s.call('get_workflow_run', { runId: mine.runId })).notes, ['Paused by an agent: checking', 'Resumed by an agent'], "each keeps its note, the reason in it")
  await assert.rejects(s.call('resume_workflow_run', { runId: mine.runId }), (e) => e.code === 'CONFLICT' && e.message === "the run isn't paused")
  await assert.rejects(s.call('complete_workflow_step', { runId: mine.runId }), (e) => e.code === 'BAD_REQUEST' && /step is required/.test(e.message))
  await assert.rejects(s.call('complete_workflow_step', { runId: mine.runId, step: -1 }), (e) => e.code === 'BAD_REQUEST' && /step must be a whole number from 0/.test(e.message))
  const waiting = (await s.call('get_workflow_run', { runId: mine.runId })).steps.at(-1).index
  await assert.rejects(s.call('complete_workflow_step', { runId: mine.runId, step: waiting }), (e) => e.code === 'BAD_REQUEST' && e.message === 'choose how the step goes on: ship, hold')
  await assert.rejects(s.call('complete_workflow_step', { runId: mine.runId, step: 0 }), (e) => e.code === 'CONFLICT' && e.message === 'that step is no longer the one the run is on')
  assert.deepEqual(await s.call('retry_workflow_step', { runId: mine.runId, step: waiting, terminalId: 'term-1', reason: 'asked twice' }), { retried: waiting })
  await s.workflows.settled(s.projectId, mine.runId)
  let run = await s.call('get_workflow_run', { runId: mine.runId })
  const retried = run.steps.find((x) => x.index === waiting)
  assert.equal(retried.setAside, true)
  const { at: retriedAt, ...manual } = retried.manual
  assert.deepEqual([manual, typeof retriedAt], [{ action: 'retry', by: 'mcp', terminalId: 'term-1', sessionTitle: 'Fix login', reason: 'asked twice' }, 'string'])
  const next = run.steps.at(-1).index
  assert.deepEqual([next, run.steps.at(-1).status], [waiting + 1, 'waiting'])
  assert.deepEqual(await s.call('fail_workflow_step', { runId: mine.runId, step: next, reason: 'stuck' }), { failed: next })
  run = await s.call('get_workflow_run', { runId: mine.runId })
  assert.deepEqual([run.status, run.steps.at(-1).error], ['failed', 'marked failed by an agent'])
  assert.deepEqual(await s.call('rerun_workflow_from_step', { runId: mine.runId, step: next }), { rerun: mine.runId, from: next })
  await s.workflows.settled(s.projectId, mine.runId)
  run = await s.call('get_workflow_run', { runId: mine.runId })
  assert.deepEqual([run.status, run.steps.at(-1).index, run.steps.find((x) => x.index === next).manual.action], ['waiting', next + 1, 'runFrom'])
  assert.deepEqual(await s.call('complete_workflow_step', { runId: mine.runId, step: next + 1, port: 'hold' }), { completed: next + 1 })
  assert.equal((await s.workflows.settled(s.projectId, mine.runId)).status, 'succeeded')
  await assert.rejects(s.call('pause_workflow_run', { runId: 'nope' }), (e) => e.code === 'NOT_FOUND')
})

test("run handling tools refuse a session of a run the target started (Run workflow, or an agent's run_workflow); the parent's session may act on the child", async (t) => {
  const s = await workflowSetup(t)
  const a = await s.save({ ...HAND, name: 'A' })
  const b = await s.save({ ...HAND, name: 'B' })
  const c = await s.save({ ...HAND, name: 'C' })
  const waiting = { status: 'waiting', endedAt: undefined }
  s.workflowRuns.save(storedRun(s.projectId, 'rA', [], { ...waiting, workflowId: a, workflowName: 'A' }))
  s.workflowRuns.save(storedRun(s.projectId, 'rB', [], { ...waiting, workflowId: b, workflowName: 'B', startedByRun: { runId: 'rA', nodeId: 'sub', workflowId: a, workflowName: 'A' } }))
  s.workflowRuns.save(storedRun(s.projectId, 'rC', [], { ...waiting, workflowId: c, workflowName: 'C', startedBy: { terminalId: 'b-agent', runId: 'rB' } }))
  runSession(s, { workflowId: a, runId: 'rA', id: 'a-agent' })
  runSession(s, { workflowId: b, runId: 'rB', id: 'b-agent' })
  runSession(s, { workflowId: c, runId: 'rC', id: 'c-agent' })
  for (const [name, args, verb] of [['pause_workflow_run', {}, 'pause'], ['resume_workflow_run', {}, 'resume'], ['complete_workflow_step', { step: 0 }, 'complete a step of'], ['fail_workflow_step', { step: 0 }, 'fail a step of'], ['retry_workflow_step', { step: 0 }, 'retry a step of'], ['rerun_workflow_from_step', { step: 0 }, 'rerun']]) {
    await assert.rejects(s.call(name, { runId: 'rA', terminalId: 'b-agent', ...args }), (e) => e.code === 'CONFLICT' && e.message === `this session comes from that run (through B): it can't ${verb} it`, name)
    await assert.rejects(s.call(name, { runId: 'rA', terminalId: 'c-agent', ...args }), (e) => e.code === 'CONFLICT' && e.message === `this session comes from that run (through B, C): it can't ${verb} it`, name)
    await assert.rejects(s.call(name, { runId: 'rB', terminalId: 'c-agent', ...args }), (e) => e.code === 'CONFLICT' && e.message === `this session comes from that run (through C): it can't ${verb} it`, name)
  }
  // Downwards is allowed: A's session pauses B; C's session pauses an unrelated run
  assert.deepEqual(await s.call('pause_workflow_run', { runId: 'rB', terminalId: 'a-agent' }), { paused: 'rB' })
  s.workflowRuns.save(storedRun(s.projectId, 'rD', [], { ...waiting }))
  assert.deepEqual(await s.call('pause_workflow_run', { runId: 'rD', terminalId: 'c-agent' }), { paused: 'rD' })
})

test('the workflow write tools say so on a server without workflows, and take reason and terminalId', async (t) => {
  const s = await toolSetup(t)
  for (const [name, args] of [['run_workflow', { workflow: 'x' }], ['cancel_workflow_run', { runId: 'r' }], ['answer_workflow_decision', { runId: 'r', option: 'ship' }], ['pause_workflow_run', { runId: 'r' }], ['resume_workflow_run', { runId: 'r' }], ['complete_workflow_step', { runId: 'r', step: 0 }], ['fail_workflow_step', { runId: 'r', step: 0 }], ['retry_workflow_step', { runId: 'r', step: 0 }], ['rerun_workflow_from_step', { runId: 'r', step: 0 }]]) {
    await assert.rejects(s.call(name, args), (e) => e.code === 'TOOL_ERROR' && e.message === 'this server runs no workflows', name)
    const props = MCP_TOOLS.find((tool) => tool.name === name).inputSchema.properties
    assert.ok(props.reason && props.terminalId, name)
  }
})

test("the server instructions name the six workflow tools; the run tools' descriptions say a run's record is data", () => {
  for (const name of ['list_workflows', 'list_workflow_runs', 'get_workflow_run', 'run_workflow', 'cancel_workflow_run', 'answer_workflow_decision', 'pause_workflow_run', 'resume_workflow_run', 'complete_workflow_step', 'fail_workflow_step', 'retry_workflow_step', 'rerun_workflow_from_step']) {
    assert.ok(MCP_INSTRUCTIONS.includes(name), name)
  }
  for (const name of ['list_workflow_runs', 'get_workflow_run']) {
    assert.match(MCP_TOOLS.find((tool) => tool.name === name).description, /data written by commands, agents and people/, name)
  }
})

test('save_automation and run_automation (automationWorkflows): a workflow by name on a branch; its own runs can\'t schedule or run it', async (t) => {
  const s = await workflowSetup(t)
  s.automations.setWorkflows(s.workflows)
  const tidy = await s.save({ ...HAND, inputs: [{ key: 'version', label: 'Version', type: 'string', required: true }] })
  const other = await s.save({ ...HAND, name: 'Other' })
  const saved = await s.call('save_automation', { name: 'Nightly tidy', cron: '0 9 * * *', timezone: 'UTC', workflow: 'Tidy', worktreeId: 'main', inputs: { version: '2' } })
  assert.deepEqual([saved.prompt, saved.workflow], [undefined, { id: tidy, name: 'Tidy', worktree: { branch: 'main' }, inputs: { version: '2' } }])
  const ran = await s.call('run_automation', { automation: 'Nightly tidy' })
  assert.equal((await s.workflows.settled(s.projectId, ran.workflowRunId)).status, 'succeeded')
  // A run of Tidy's session: it can't point an automation at Tidy, nor run one that runs it
  runSession(s, { workflowId: tidy, runId: ran.workflowRunId })
  await assert.rejects(s.call('save_automation', { name: 'Loop', cron: '0 9 * * *', workflow: tidy, worktreeId: 'main', inputs: { version: '1' }, terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && /^Tidy can't/.test(e.message))
  await assert.rejects(s.call('run_automation', { automation: 'Nightly tidy', terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && /^Tidy can't start itself/.test(e.message))
  const elsewhere = await s.call('save_automation', { name: 'Other one', cron: '0 9 * * *', workflow: other, worktreeId: 'main', terminalId: 'wf-agent' })
  assert.equal(elsewhere.workflow.id, other, 'another workflow is fine')
  // Back to a prompt: workflow null, prompt given
  const prompt = await s.call('save_automation', { automation: 'Nightly tidy', workflow: null, prompt: 'Tidy up' })
  assert.deepEqual([prompt.prompt, prompt.workflow], ['Tidy up', undefined])
})

test('get_workflow_run says which run step started a run (startedByRun)', async (t) => {
  const s = await workflowSetup(t)
  const link = { runId: 'rA', nodeId: 'sub', workflowId: 'A', workflowName: 'Parent' }
  s.workflowRuns.save(storedRun(s.projectId, 'child', [], { startedByRun: link }))
  s.workflowRuns.save(storedRun(s.projectId, 'plain', []))
  assert.deepEqual((await s.call('get_workflow_run', { runId: 'child' })).startedByRun, link)
  assert.equal((await s.call('get_workflow_run', { runId: 'plain' })).startedByRun, undefined)
})

test("run_workflow's chain follows a Run workflow start: B started by A's step can't start A, whatever started B's session", async (t) => {
  const s = await workflowSetup(t)
  const a = await s.save({ ...HAND, name: 'A' })
  const b = await s.save({ ...HAND, name: 'B' })
  s.workflowRuns.save(storedRun(s.projectId, 'rA', [], { workflowId: a, workflowName: 'A' }))
  s.workflowRuns.save(storedRun(s.projectId, 'rB', [], { workflowId: b, workflowName: 'B', startedByRun: { runId: 'rA', nodeId: 'sub', workflowId: a, workflowName: 'A' } }))
  runSession(s, { workflowId: b, runId: 'rB', id: 'b-agent' })
  await assert.rejects(s.call('run_workflow', { workflow: 'A', terminalId: 'b-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't start itself: this session comes from one of its runs (through B)")
})

test('run_workflow follows the chain of runs: A whose agent started B is refused to B\'s agent, C is not; past 10 runs the walk stops', async (t) => {
  const s = await workflowSetup(t)
  const a = await s.save({ ...HAND, name: 'A' })
  const b = await s.save({ ...HAND, name: 'B' })
  const c = await s.save({ ...HAND, name: 'C' })
  const runA = await s.call('run_workflow', { workflow: a })
  runSession(s, { workflowId: a, runId: runA.runId, id: 'a-agent' })
  const runB = await s.call('run_workflow', { workflow: b, terminalId: 'a-agent' })
  runSession(s, { workflowId: b, runId: runB.runId, id: 'b-agent' })
  await assert.rejects(s.call('run_workflow', { workflow: 'A', terminalId: 'b-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't start itself: this session comes from one of its runs (through B)")
  const runC = await s.call('run_workflow', { workflow: c, terminalId: 'b-agent' })
  assert.equal((await s.workflows.settled(s.projectId, runC.runId)).status, 'succeeded', 'A → B → C')
  runSession(s, { workflowId: c, runId: runC.runId, id: 'c-agent' })
  await assert.rejects(s.call('run_workflow', { workflow: a, terminalId: 'c-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't start itself: this session comes from one of its runs (through B, C)")
  await assert.rejects(s.call('run_workflow', { workflow: b, terminalId: 'c-agent' }), (e) => e.code === 'CONFLICT' && e.message === "B can't start itself: this session comes from one of its runs (through C)")
  // W0 → W1 → … → W10: from W10's agent the walk sees W10 down to W1 (10 runs) and stops before W0
  const ids = []
  let caller
  for (let i = 0; i <= 10; i++) {
    ids.push(await s.save({ ...HAND, name: `W${i}` }))
    const run = await s.call('run_workflow', { workflow: ids[i], ...(caller ? { terminalId: caller } : {}) })
    caller = `w${i}-agent`
    runSession(s, { workflowId: ids[i], runId: run.runId, id: caller })
  }
  await assert.rejects(s.call('run_workflow', { workflow: ids[1], terminalId: caller }), (e) => e.code === 'CONFLICT' && /^W1 can't start itself: this session comes from one of its runs \(through W2, W3, /.test(e.message))
  const deep = await s.call('run_workflow', { workflow: ids[0], terminalId: caller })
  assert.equal((await s.workflows.settled(s.projectId, deep.runId)).status, 'succeeded', 'W0 is past the 10 runs walked')
})

test('answer_workflow_decision: a label several options share is refused with their keys; a key still wins', async (t) => {
  const s = await workflowSetup(t)
  const options = [{ key: 'a', label: 'Go' }, { key: 'b', label: 'go ' }, { key: 'go', label: 'Stop' }]
  const id = await s.save({
    name: 'Pick',
    nodes: [wfNode('t', 'trigger.manual', { allowNoWorktree: true }), wfNode('ask', 'decide.request', { question: 'Which?', options }), wfNode('end', 'logic.end')],
    edges: [wfEdge('t', 'next', 'ask'), wfEdge('ask', 'a', 'end'), wfEdge('ask', 'b', 'end'), wfEdge('ask', 'go', 'end')]
  })
  const run = await s.call('run_workflow', { workflow: id })
  await s.workflows.settled(s.projectId, run.runId)
  await assert.rejects(s.call('answer_workflow_decision', { runId: run.runId, option: 'GO' }), (e) => e.code === 'BAD_REQUEST' && e.message === '"GO" names several options: pass the key (a, b)')
  assert.deepEqual(await s.call('answer_workflow_decision', { runId: run.runId, option: 'go' }), { answered: 'go' }, 'the key go, not the labels Go and go')
})

test('the workflow write tools read terminalId once, trimmed, for the guards and the attribution alike', async (t) => {
  const s = await workflowSetup(t)
  const release = await s.save(ASK)
  fixLogin(s)
  const mine = await s.call('run_workflow', { workflow: release, worktreeId: s.main.worktree, terminalId: ' term-1 ' })
  const waiting = await s.workflows.settled(s.projectId, mine.runId)
  assert.deepEqual(waiting.startedBy, { terminalId: 'term-1', sessionTitle: 'Fix login' })
  runSession(s, { workflowId: release, runId: mine.runId })
  await assert.rejects(s.call('run_workflow', { workflow: release, worktreeId: s.main.worktree, terminalId: ' wf-agent ' }), (e) => e.code === 'CONFLICT')
  await assert.rejects(s.call('cancel_workflow_run', { runId: mine.runId, terminalId: ' wf-agent ' }), (e) => e.code === 'CONFLICT')
  await assert.rejects(s.call('answer_workflow_decision', { runId: mine.runId, option: 'ship', terminalId: ' wf-agent ' }), (e) => e.code === 'CONFLICT')
  await assert.rejects(s.call('cancel_workflow_run', { runId: mine.runId, terminalId: ['wf-agent'] }), (e) => e.code === 'BAD_REQUEST' && /terminalId must be a string/.test(e.message))
  assert.deepEqual(await s.call('cancel_workflow_run', { runId: mine.runId, terminalId: '\tterm-1\n' }), { cancelled: mine.runId })
  assert.deepEqual(s.workflowRuns.get(s.projectId, mine.runId).cancelledBy, { terminalId: 'term-1', sessionTitle: 'Fix login' })
})

test('run_workflow refuses an empty or non-string worktreeId', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  for (const worktreeId of ['', '   ', 5, {}]) {
    await assert.rejects(s.call('run_workflow', { workflow: tidy, worktreeId }), (e) => e.code === 'BAD_REQUEST' && e.message === 'worktreeId must be a worktree id, path or branch', JSON.stringify(worktreeId))
  }
  assert.equal((await s.workflows.settled(s.projectId, (await s.call('run_workflow', { workflow: tidy, worktreeId: ` ${s.main.worktree} ` })).runId)).subject.worktreeId, s.main.worktree, 'trimmed')
  assert.deepEqual(await s.call('list_workflow_runs', { limit: 5 }).then((r) => r.length), 1)
})

test("run_workflow's chain follows run ids: with A's session closed, B's agent still can't start A; runId comes from the session, never the call", async (t) => {
  const s = await workflowSetup(t)
  const a = await s.save({ ...HAND, name: 'A' })
  const b = await s.save({ ...HAND, name: 'B' })
  const runA = await s.call('run_workflow', { workflow: a })
  runSession(s, { workflowId: a, runId: runA.runId, id: 'a-agent' })
  const runB = await s.call('run_workflow', { workflow: b, terminalId: 'a-agent' })
  assert.deepEqual(s.workflowRuns.get(s.projectId, runB.runId).startedBy, { terminalId: 'a-agent', sessionTitle: 'Release agent', runId: runA.runId })
  runSession(s, { workflowId: b, runId: runB.runId, id: 'b-agent' })
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees[0].sessions = d.repositories[0].worktrees[0].sessions.filter((x) => x.id !== 'a-agent')
  })
  await assert.rejects(s.call('run_workflow', { workflow: a, terminalId: 'b-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't start itself: this session comes from one of its runs (through B)")
  fixLogin(s)
  const plain = await s.call('run_workflow', { workflow: b, terminalId: 'term-1', runId: runA.runId })
  assert.deepEqual(s.workflowRuns.get(s.projectId, plain.runId).startedBy, { terminalId: 'term-1', sessionTitle: 'Fix login' }, 'a runId argument is not read')
})

test("list_workflows (W6a): names a quick button the project lost since the save; runnable still follows run_workflow, which starts it", async (t) => {
  const s = await workflowSetup(t)
  s.projects.apply(s.projectId, (d) => { d.settings.terminalButtons = [{ id: 'qb1', label: 'Fix', text: 'Fix it' }] })
  const id = await s.save({
    name: 'Quick', nodes: [wfNode('t', 'trigger.manual'), wfNode('q', 'action.quickButton', { buttonId: 'qb1', where: 'new' }), wfNode('end', 'logic.end')],
    edges: [wfEdge('t', 'next', 'q'), wfEdge('q', 'next', 'end')]
  })
  let [listed] = await s.call('list_workflows', {})
  assert.deepEqual([listed.id, listed.enabled, listed.runnable, listed.problems], [id, true, true, undefined])
  s.projects.apply(s.projectId, (d) => { d.settings.terminalButtons = [] })
  ;[listed] = await s.call('list_workflows', {})
  assert.deepEqual([listed.enabled, listed.runnable, listed.problems], [true, true, ["q: that quick button isn't in this project"]])
})

test('W7c: an any-ticket run\'s trigger has event and ticket in list_workflow_runs and get_workflow_run; a linked one keeps kind, by and test', async (t) => {
  const s = await workflowSetup(t)
  const ticket = { id: 'ENG-7', status: 'In Review', title: 'Fix login', url: 'https://linear.example/ENG-7' }
  s.workflowRuns.save(storedRun(s.projectId, 'any', [], { trigger: { kind: 'ticket', by: 'ticket', test: false, scope: 'any', event: 'entered', ticket }, startedAt: 3000 }))
  s.workflowRuns.save(storedRun(s.projectId, 'linked', [], { trigger: { kind: 'ticket', by: 'ticket', test: true, from: 'Todo', to: 'Done', byWorkflow: false }, startedAt: 2000 }))
  const [any, linked] = await s.call('list_workflow_runs', {})
  assert.deepEqual([any.id, any.trigger], ['any', { kind: 'ticket', by: 'ticket', test: false, event: 'entered', ticket }])
  assert.deepEqual([linked.id, linked.trigger], ['linked', { kind: 'ticket', by: 'ticket', test: true }])
  assert.deepEqual((await s.call('get_workflow_run', { runId: 'any' })).trigger, { kind: 'ticket', by: 'ticket', test: false, event: 'entered', ticket })
  assert.deepEqual((await s.call('get_workflow_run', { runId: 'linked' })).trigger, { kind: 'ticket', by: 'ticket', test: true })
})

// ---- Workflow authoring ---------------------------------------------------------------------------------

const SHELL_FLOW = {
  name: 'Built',
  nodes: [{ id: 't', kind: 'trigger.manual', config: {} }, { id: 'run', kind: 'action.shell', config: { command: 'echo hi' } }, { id: 'end', kind: 'logic.end', config: {} }],
  edges: [{ from: { node: 't', port: 'next' }, to: { node: 'run' } }, { from: { node: 'run', port: 'next' }, to: { node: 'end' } }]
}
const storedWf = (s, id) => s.projects.require(s.projectId).workflows?.find((w) => w.id === id)

test("describe_workflow_steps: the index with the project's ids, and kinds in full", async (t) => {
  const s = await workflowSetup(t)
  const index = await s.call('describe_workflow_steps', {})
  assert.equal(index.steps.length, 33)
  assert.equal(index.project.repositories[0].id, s.projects.require(s.projectId).repositories[0].id)
  const { steps } = await s.call('describe_workflow_steps', { kinds: ['action.shell'] })
  assert.equal(steps[0].kind, 'action.shell')
  await assert.rejects(s.call('describe_workflow_steps', { kinds: ['nope'] }), (e) => e.code === 'BAD_REQUEST' && /nope/.test(e.message))
})

test('save_workflow creates it off, laid out, with edge ids; get_workflow reads it back; a no-change save changes nothing', async (t) => {
  const s = await workflowSetup(t)
  const saved = await s.call('save_workflow', { workflow: { ...SHELL_FLOW, enabled: true }, reason: 'Run the tests by hand' })
  assert.deepEqual([saved.enabled, saved.changed, saved.version, saved.problems], [false, true, 1, []])
  assert.equal(saved.note, 'Only the user turns a workflow on or off, on the Workflows page.')
  const got = await s.call('get_workflow', { workflow: 'built' })
  assert.deepEqual(got.edges.map((e) => e.id), ['t-next', 'run-next'])
  assert.deepEqual(got.nodes.map((n) => n.position.x), [0, 280, 560])
  assert.equal(got.trigger, 'manual')
  const again = await s.call('save_workflow', { workflow: got, expectedVersion: got.version })
  assert.deepEqual([again.changed, again.version], [false, 1])
  assert.equal(again.note, undefined)
})

test('save_workflow: an update needs expectedVersion; a stale one is CONFLICT; the stored on/off is kept', async (t) => {
  const s = await workflowSetup(t)
  const id = await s.save(HAND)
  const got = await s.call('get_workflow', { workflow: id })
  await assert.rejects(s.call('save_workflow', { workflow: { ...got, name: 'Tidier' } }), (e) => e.code === 'BAD_REQUEST' && /expectedVersion is required/.test(e.message))
  await assert.rejects(s.call('save_workflow', { workflow: { ...got, name: 'Tidier' }, expectedVersion: got.version + 1 }), (e) => e.code === 'CONFLICT' && /changed elsewhere/.test(e.message))
  const saved = await s.call('save_workflow', { workflow: { ...got, name: 'Tidier', enabled: false }, expectedVersion: got.version })
  assert.deepEqual([saved.enabled, saved.changed, saved.version], [true, true, got.version + 1])
  assert.equal(storedWf(s, id).name, 'Tidier')
  assert.equal(storedWf(s, id).enabled, true, 'an agent asking for off is ignored too')
})

test('save_workflow: problems come back in full and the workflow is stored off', async (t) => {
  const s = await workflowSetup(t)
  const id = await s.save(HAND)
  const got = await s.call('get_workflow', { workflow: id })
  const saved = await s.call('save_workflow', { workflow: { ...got, edges: [] }, expectedVersion: got.version })
  assert.ok(saved.problems.some((p) => p.severity === 'error' && p.nodeId === 't'))
  assert.equal(saved.enabled, false, 'workflow.save stores a workflow with errors off')
})

test("save_workflow: an unknown id is NOT_FOUND; a bad shape is workflow.save's BAD_REQUEST", async (t) => {
  const s = await workflowSetup(t)
  await assert.rejects(s.call('save_workflow', { workflow: { ...SHELL_FLOW, id: 'nope' }, expectedVersion: 1 }), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(s.call('save_workflow', { workflow: { ...SHELL_FLOW, nodes: [{ id: 't', kind: 'action.nope', config: {} }] } }), (e) => e.code === 'BAD_REQUEST' && /unknown kind/.test(e.message))
  await assert.rejects(s.call('save_workflow', {}), (e) => e.code === 'BAD_REQUEST' && /workflow is required/.test(e.message))
})

test("save_workflow and delete_workflow refuse a run's own session; another session may", async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  runSession(s, { workflowId: tidy, runId: 'r-own' })
  const got = await s.call('get_workflow', { workflow: tidy })
  await assert.rejects(s.call('save_workflow', { workflow: got, expectedVersion: got.version, terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && e.message === "Tidy can't be changed by its own runs: this session is one of its runs")
  await assert.rejects(s.call('delete_workflow', { workflow: tidy, terminalId: 'wf-agent' }), (e) => e.code === 'CONFLICT' && e.message === "Tidy can't be deleted by its own runs: this session is one of its runs")
  assert.equal((await s.call('save_workflow', { workflow: { ...SHELL_FLOW }, terminalId: 'wf-agent' })).enabled, false, 'creating another is fine')
})

test('delete_workflow deletes it and its runs; a run going is CONFLICT', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  const ask = await s.save(ASK)
  await s.start(ask, { worktree: true })
  await assert.rejects(s.call('delete_workflow', { workflow: ask }), (e) => e.code === 'CONFLICT' && /cancel it first/.test(e.message))
  assert.deepEqual(await s.call('delete_workflow', { workflow: 'Tidy', reason: 'Not needed' }), { deleted: tidy })
  assert.equal(storedWf(s, tidy), undefined)
})

test("an agent's save and delete name its session and reason in the project's history", async (t) => {
  const s = await workflowSetup(t)
  fixLogin(s)
  const { id } = await s.call('save_workflow', { workflow: SHELL_FLOW, terminalId: 'term-1', reason: 'User asked for a test runner' })
  await s.call('delete_workflow', { workflow: id, terminalId: 'term-1', reason: 'Replaced' })
  const { entries } = await s.call('get_project_history', { level: 3, types: ['workflow'] })
  const mine = entries.map(({ at, id: _id, ...rest }) => rest)
  assert.equal(mine.length, 2)
  assert.deepEqual(mine.map((e) => [e.type, e.subject, e.by, e.reason]), [
    ['workflow', 'Built', 'MCP · Fix login', 'Replaced'],
    ['workflow', 'Built', 'MCP · Fix login', 'User asked for a test runner']
  ])
  assert.deepEqual(s.history.feed(s.projectId, { types: ['workflow'] }).events.map((e) => e.kind), ['workflow.deleted', 'workflow.created'])
})

test('save_workflow: errors that turn an enabled workflow off say so; a stored-off one asked on stays off with the other note', async (t) => {
  const s = await workflowSetup(t)
  const id = await s.save(HAND)
  const got = await s.call('get_workflow', { workflow: id })
  const saved = await s.call('save_workflow', { workflow: { ...got, edges: [] }, expectedVersion: got.version, })
  assert.equal(saved.enabled, false)
  assert.equal(saved.note, 'Its errors turned it off; only the user can turn it on again, on the Workflows page. Tell them once it is fixed.')
  const off = await s.call('get_workflow', { workflow: id })
  const again = await s.call('save_workflow', { workflow: { ...off, enabled: true }, expectedVersion: off.version })
  assert.equal(again.enabled, false)
  assert.equal(again.note, 'Only the user turns a workflow on or off, on the Workflows page.')
})

test('delete_workflow removes its past runs', async (t) => {
  const s = await workflowSetup(t)
  const tidy = await s.save(HAND)
  const run = await s.call('run_workflow', { workflow: tidy })
  await s.workflows.settled(s.projectId, run.runId)
  assert.equal(s.workflowRuns.list(s.projectId, tidy).length, 1)
  await s.call('delete_workflow', { workflow: tidy })
  assert.deepEqual(s.workflowRuns.list(s.projectId, tidy), [])
})

test("save_workflow's chain guard names the runs a session came through", async (t) => {
  const s = await workflowSetup(t)
  const a = await s.save({ ...HAND, name: 'A' })
  const b = await s.save({ ...HAND, name: 'B' })
  const runA = await s.call('run_workflow', { workflow: a })
  runSession(s, { workflowId: a, runId: runA.runId, id: 'a-agent' })
  const runB = await s.call('run_workflow', { workflow: b, terminalId: 'a-agent' })
  runSession(s, { workflowId: b, runId: runB.runId, id: 'b-agent' })
  const got = await s.call('get_workflow', { workflow: a })
  await assert.rejects(s.call('save_workflow', { workflow: got, expectedVersion: got.version, terminalId: 'b-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't be changed by its own runs: this session comes from one of its runs (through B)")
  await assert.rejects(s.call('delete_workflow', { workflow: a, terminalId: 'b-agent' }), (e) => e.code === 'CONFLICT' && e.message === "A can't be deleted by its own runs: this session comes from one of its runs (through B)")
})

test('save_workflow: a null id creates; an id that is not a string is BAD_REQUEST; expectedVersion without an id is refused', async (t) => {
  const s = await workflowSetup(t)
  const made = await s.call('save_workflow', { workflow: { ...SHELL_FLOW, id: null } })
  assert.equal(made.version, 1)
  for (const id of [5, '', '  ']) {
    await assert.rejects(s.call('save_workflow', { workflow: { ...SHELL_FLOW, id }, expectedVersion: 1 }), (e) => e.code === 'BAD_REQUEST' && e.message === 'workflow.id must be a workflow id from get_workflow; omit it to create one', String(id))
  }
  await assert.rejects(s.call('save_workflow', { workflow: { ...SHELL_FLOW, name: 'Other' }, expectedVersion: 1 }), (e) => e.code === 'BAD_REQUEST' && e.message === "expectedVersion is for an update: pass the workflow's id")
})

// Worker servers 2a: a worker's agent calls home's tools with its own session id, which is only in home's merged view.
/** toolSetup with a `merged` dep: the saved project plus a worker row (on server w1 "B") holding session ws1. */
async function mergedSetup(t, { withMerged = true } = {}) {
  let projects
  const merged = (pid) => {
    const saved = projects.require(pid)
    const repo = saved.repositories[0]
    const row = {
      ...repo.worktrees[0], id: 'ww1', path: '/worker/b/feat-w', branch: 'feat/w', isMain: false,
      sessions: [{ id: 'ws1', title: 'On the worker', llm: { provider: 'claude' }, queue: [], status: 'working', ptyId: 'w0:pty-9' }],
      server: { id: 'w1', name: 'B' }
    }
    return { ...saved, repositories: [{ ...repo, worktrees: [...repo.worktrees, row] }, ...saved.repositories.slice(1)] }
  }
  const s = await toolSetup(t, withMerged ? { merged: (pid) => merged(pid) } : {})
  projects = s.projects
  return s
}

test('worker servers: get_current_session finds a worker session in the merged view, with its worktree and server', async (t) => {
  const s = await mergedSetup(t)
  const me = await s.call('get_current_session', { terminalId: 'ws1' })
  assert.equal(me.terminalId, 'ws1')
  assert.equal(me.title, 'On the worker')
  assert.equal(me.status, 'working')
  assert.equal(me.worktree.worktree, 'ww1')
  assert.equal(me.worktree.branch, 'feat/w')
  assert.deepEqual(me.server, { id: 'w1', name: 'B' })
  // A home session has no server.
  const { terminalId } = await s.call('start_session', { worktree: 'main' })
  const home = await s.call('get_current_session', { terminalId })
  assert.equal(home.terminalId, terminalId)
  assert.equal('server' in home, false)
})

test('worker servers: without merged, a worker session id is unknown to get_current_session', async (t) => {
  const s = await mergedSetup(t, { withMerged: false })
  await assert.rejects(s.call('get_current_session', { terminalId: 'ws1' }), /No session/)
})

test('worker servers: history attribution names a worker session (merged view); without merged it is left out', async (t) => {
  const s = await mergedSetup(t)
  await s.call('set_worktree_note', { worktree: 'main', note: 'n', reason: 'from B', terminalId: 'ws1' })
  const repoId = s.projects.require(s.projectId).repositories[0].id
  const [event] = s.history.list(s.projectId, repoId, 'main').events
  assert.deepEqual([event.kind, event.actor, event.reason], ['note', { kind: 'mcp', terminalId: 'ws1', sessionTitle: 'On the worker' }, 'from B'])

  const plain = await mergedSetup(t, { withMerged: false })
  await plain.call('set_worktree_note', { worktree: 'main', note: 'n', reason: 'from B', terminalId: 'ws1' })
  const plainRepo = plain.projects.require(plain.projectId).repositories[0].id
  const [plainEvent] = plain.history.list(plain.projectId, plainRepo, 'main').events
  assert.deepEqual(plainEvent.actor, { kind: 'mcp' })
})

test('list_servers: home alone with its labels when the project has no workers', async (t) => {
  const s = await toolSetup(t, { homeLabels: () => ({ detected: ['linux', 'x64'], custom: ['gpu'] }) })
  const out = await s.call('list_servers', {})
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'home')
  assert.equal(out[0].name, 'home', 'no configured name: home is called home')
  assert.equal(out[0].state, 'connected')
  assert.deepEqual(out[0].labels, { detected: ['linux', 'x64'], custom: ['gpu'] })
})

test('list_servers: workers from the merged view, with state, accepting, labels and load', async (t) => {
  const merged = (pid, project) => ({
    ...project,
    workers: [{ id: 'w1', url: 'ws://b:1/', name: 'B', accepting: false }],
    workerStatus: { w1: { state: 'offline', labels: { detected: ['macos'], custom: [] }, load: { runningAgents: 1, loadavg1: 0.5, cpus: 8 } } }
  })
  const s = await toolSetup(t, { homeLabels: () => ({ detected: ['linux'], custom: [] }), mergedFrom: merged })
  const out = await s.call('list_servers', {})
  assert.deepEqual(out[1], { id: 'w1', name: 'B', state: 'offline', accepting: false, labels: { detected: ['macos'], custom: [] }, load: { runningAgents: 1, loadavg1: 0.5, cpus: 8 } })
})

test('run_workflow (2c-1): a worker worktree, by id or branch, starts a run on it', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerSession, view: withWorkerSession })
  const id = await s.save({ ...HAND })
  const { runId } = await s.call('run_workflow', { workflow: id, worktreeId: 'feat/mac' })
  assert.deepEqual(s.workflowRuns.get(s.projectId, runId).subject, { repositoryId: s.main.repoId, worktreeId: 'kw' })
})

test('create_worktree (2c-1): server by name or id, and requires, go through the hub; the answer says where', async (t) => {
  const routed = []
  const route = (method, params) => {
    routed.push([method, params])
    if (method !== 'worktree.create') return undefined
    return Promise.resolve({ ok: true, result: { worktreeId: 'kw', server: 'wk1' } })
  }
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  const out = await s.call('create_worktree', { branch: 'feat/mac', server: 'Mac-Mini', requires: ['xcode'] })
  assert.deepEqual(routed[0], ['worktree.create', { projectId: s.projectId, repoId: routed[0][1].repoId, branch: 'feat/mac', createBranch: true, server: 'wk1', requires: ['xcode'] }])
  assert.equal(out.path, '/mac/k')
  assert.equal(out.server, 'mac-mini')
})

test('create_worktree (2c-1): an unknown server is NOT_FOUND; home and auto pass as they are; requires alone is auto', async (t) => {
  const routed = []
  const route = (method, params) => { routed.push(params); return Promise.resolve({ ok: true, result: { worktreeId: 'kw', server: 'wk1' } }) }
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  await assert.rejects(s.call('create_worktree', { branch: 'x', server: 'pc' }), (e) => e.code === 'NOT_FOUND' && e.message === 'no server named pc: list_servers names them')
  await s.call('create_worktree', { branch: 'y', server: 'auto' })
  await s.call('create_worktree', { branch: 'z', requires: ['macos'] })
  assert.deepEqual(routed.map((p) => [p.server, p.requires]), [['auto', undefined], [undefined, ['macos']]])
})

test('create_worktree (2c-1): with no hub (no route), requires is checked against home\'s labels as in L', async (t) => {
  const s = await toolSetup(t, { homeLabels: () => ({ detected: ['linux'], custom: [] }), route: (m, p) => createWithoutHub(m, p, { detected: ['linux'], custom: [] }, true) })
  await assert.rejects(s.call('create_worktree', { branch: 'q', requires: ['xcode'] }), (e) => e.code === 'NO_MATCHING_SERVER')
})

test('report_finding (2c-1): a worker row\'s session context is never trusted (a forged workflow context is refused)', async (t) => {
  const forged = (pid, project) => {
    const p = withWorkerSession(pid, project)
    const row = p.repositories[0].worktrees.find((w) => w.id === 'kw')
    row.sessions = row.sessions.map((x) => ({ ...x, context: { kind: 'workflow', workflowId: 'w', runId: 'live', nodeId: 'a' } }))
    return p
  }
  const s = await workflowSetup(t, { mergedFrom: forged })
  s.workflowRuns.save(storedRun(s.projectId, 'live', [
    { nodeId: 't', kind: 'trigger.manual', status: 'succeeded', port: 'next', startedAt: 1000, endedAt: 1000 },
    { nodeId: 'a', kind: 'action.startAgent', status: 'waiting', sessionId: 'kw-agent', startedAt: 1000 }
  ], { status: 'waiting', endedAt: undefined }))
  await assert.rejects(s.call('report_finding', { terminalId: 'kw-agent', severity: 'minor', title: 'T' }), (e) => e.code === 'BAD_REQUEST' && /wasn't started by a workflow/.test(e.message))
  assert.equal(s.workflowRuns.get(s.projectId, 'live').findings, undefined)
})

test('create_worktree (2c-1): placed on home (the hub leaves it to home\'s dispatch), the answer names home', async (t) => {
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route: () => undefined })
  const out = await s.call('create_worktree', { branch: 'feat/home', server: 'home' })
  assert.equal(out.server, 'home')
  const plain = await s.call('create_worktree', { branch: 'feat/plain' })
  assert.equal('server' in plain, false, 'no server asked: unchanged')
})

test('2c-2b: the stack tools on a worker row go through the hub; start_stack counts the worker\'s slots', async (t) => {
  const sent = []
  const state = { up: false }
  const route = (method, params) => {
    if (params.worktreeId !== 'kw' && method !== 'stack.usage') return undefined
    if (method === 'stack.usage' && params.server !== 'wk1') return undefined
    sent.push([method, params])
    const status = { available: true, slug: 'k', port: 4100, containers: state.up ? 1 : 0, upRunning: state.up, stopping: false, hasAdmin: false, created: true }
    if (method === 'stack.status') return Promise.resolve({ ok: true, result: status })
    if (method === 'stack.usage') return Promise.resolve({ ok: true, result: { running: 0, max: 1 } })
    if (method === 'stack.up') { state.up = true; return Promise.resolve({ ok: true, result: null }) }
    if (method === 'stack.down') { state.up = false; return Promise.resolve({ ok: true, result: 0 }) }
    if (method === 'stack.log') return Promise.resolve({ ok: true, result: { text: 'one\ntwo\n', offset: 8 } })
    return Promise.resolve({ ok: true, result: null })
  }
  // No machine dep: a worker's stacks are the worker's
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  assert.equal((await s.call('get_stack', { worktree: 'feat/mac' })).state, 'stopped')
  const up = await s.call('start_stack', { worktree: 'feat/mac' })
  assert.equal(up.state, 'running')
  assert.deepEqual(sent.map(([m]) => m), ['stack.status', 'stack.status', 'stack.usage', 'stack.up', 'stack.status'])
  assert.deepEqual(sent.find(([m]) => m === 'stack.usage')[1], { projectId: s.projectId, server: 'wk1' })
  assert.equal((await s.call('stop_stack', { worktree: 'feat/mac' })).state, 'stopped')
  assert.equal((await s.call('read_stack_log', { worktree: 'kw' })).output, 'one\ntwo')
  // A home row with no stack service is still refused
  await assert.rejects(s.call('get_stack', { worktree: 'main' }), /does not run dev stacks/)
})

test('2c-2b: start_stack on a worker at its limit names the worker', async (t) => {
  const route = (method, params) => {
    if (params.worktreeId !== 'kw' && method !== 'stack.usage') return undefined
    if (method === 'stack.status') return Promise.resolve({ ok: true, result: { available: true, slug: 'k', port: 4100, containers: 0, upRunning: false, stopping: false, hasAdmin: false, created: true } })
    if (method === 'stack.usage') return Promise.resolve({ ok: true, result: { running: 1, max: 1 } })
    return Promise.resolve({ ok: true, result: null })
  }
  const s = await toolSetup(t, { mergedFrom: withWorkerSession, route })
  await assert.rejects(s.call('start_stack', { worktree: 'feat/mac' }), (e) => e.code === 'BAD_REQUEST' && e.message === '1 of 1 dev stacks are running on mac-mini (its limit); stop one or wait')
})

/** SP8: the merged view with a worker's row at home's main checkout path (its clone at the same path), on feat/mac */
const withWorkerAtHomePath = (pid, project) => ({
  ...project,
  workers: [{ id: 'wk1', url: 'ws://mac:1/', name: 'mac-mini', accepting: true }],
  repositories: project.repositories.map((r, i) => (i > 0 ? r : { ...r, worktrees: [...r.worktrees, { id: 'kw', name: 'k', path: r.path, branch: 'feat/mac', isMain: false, loaded: false, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }))
})

test("SP8: a bridged call from a worker's agent with a shared path acts on the worker's row; a home agent's on home's", async (t) => {
  const s = await toolSetup(t, { mergedFrom: withWorkerAtHomePath })
  // set_worktree_note: the worker's row's branch, not home's main
  assert.deepEqual(await s.call('set_worktree_note', { worktree: s.a, note: 'mac' }, undefined, { server: 'wk1' }), { branch: 'feat/mac' })
  assert.deepEqual(await s.call('set_worktree_note', { worktree: s.a, note: 'home' }), { branch: 'main' })
  const data = s.projects.require(s.projectId).repositories[0].branchData
  assert.deepEqual([data['feat/mac']?.note, data.main?.note], ['mac', 'home'])
  // get_pull_request: the worker's row's branch
  await assert.rejects(s.call('get_pull_request', { worktree: s.a }, undefined, { server: 'wk1' }), /^Error: feat\/mac has no linked pull request/)
  await assert.rejects(s.call('get_pull_request', { worktree: s.a }), /^Error: main has no linked pull request/)
})

test("F2: a worker's agent's load_worktree, unload_worktree, start_session or remove_worktree on a worker row is refused up front; home's row still works", async (t) => {
  const s = await toolSetup(t, { mergedFrom: withWorkerAtHomePath })
  const sent = []
  const calls = []
  for (const [tool, args] of [['load_worktree', {}], ['unload_worktree', {}], ['start_session', {}], ['remove_worktree', { force: true }]]) {
    for (const worktree of [s.a, 'feat/mac', 'kw']) {
      calls.push(tool)
      await assert.rejects(s.call(tool, { worktree, ...args }, undefined, { server: 'wk1' }), (e) => {
        sent.push([tool, e.code, e.details?.reason])
        return e.message === `${tool} isn't available for worktrees on worker servers from an agent yet`
      }, `${tool} ${worktree}`)
    }
  }
  assert.deepEqual(sent, calls.map((tool) => [tool, 'BAD_REQUEST', 'worker']))
  // Nothing ran: no session started, home's main checkout still unloaded
  assert.equal(s.spawned.length, 0)
  // A bad argument is still refused as before, and a home row named by a worker's agent works
  await assert.rejects(s.call('remove_worktree', { worktree: 'feat/mac', force: 'x' }, undefined, { server: 'wk1' }), /force must be a boolean/)
  const home = await s.call('create_worktree', { branch: 'feat/home' })
  assert.deepEqual(await s.call('load_worktree', { worktree: home.branch }, undefined, { server: 'wk1' }), { loaded: true, sessions: [] })
})

/** 2c-2b: the merged view with a worker's main checkout (on main, as home's) */
const withWorkerMain = (pid, project) => ({
  ...project,
  workers: [{ id: 'wk1', url: 'ws://mac:1/', name: 'mac-mini', accepting: true }],
  repositories: project.repositories.map((r, i) => (i > 0 ? r : { ...r, worktrees: [...r.worktrees, { id: 'kmain', name: 'a', path: '/mac/a', branch: 'main', isMain: true, loaded: false, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] }))
})

test('resolveWorktree (2c-2b): a branch or name on home and on workers is home\'s row; only workers\' rows stay ambiguous', async (t) => {
  const s = await workflowSetup(t, { mergedFrom: withWorkerMain })
  const view = withWorkerMain(s.projectId, s.projects.require(s.projectId))
  assert.equal(resolveWorktree(view, 'main').worktree.id, s.main.worktree)
  assert.equal(resolveWorktree(view, 'kmain').worktree.id, 'kmain', 'by id: the worker\'s')
  assert.equal(resolveWorktree(view, '/mac/a').worktree.id, 'kmain', 'by path: the worker\'s')
  const tidy = await s.save(HAND)
  const ran = await s.call('run_workflow', { workflow: tidy, worktreeId: 'main' })
  assert.equal((await s.workflows.settled(s.projectId, ran.runId)).subject.worktreeId, s.main.worktree)
  // Two workers' rows (none home's) are still ambiguous
  const twoWorkers = { ...view, repositories: view.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, { id: 'k2', name: 'k', path: '/pc/k', branch: 'feat/x', isMain: false, loaded: false, sessions: [], server: { id: 'wk2', name: 'pc' } }, { id: 'k3', name: 'k3', path: '/mac/k3', branch: 'feat/x', isMain: false, loaded: false, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }] })) }
  assert.throws(() => resolveWorktree(twoWorkers, 'feat/x'), (e) => e.code === 'BAD_REQUEST' && /matches several worktrees/.test(e.message))
})
