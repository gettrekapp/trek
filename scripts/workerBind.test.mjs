// scripts/workerBind.test.mjs — worker side: worker.bind, server.mintWorkerToken, server.load, hidden worker projects.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realPath } from '../src/host/pathContainment.ts'
import { saveConfig } from '../server/src/config.ts'
import { ConfigStore } from '../server/src/configStore.ts'
import { GitPoller } from '../server/src/git/poller.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { ProjectStore } from '../server/src/projects/store.ts'
import { TopicHub } from '../server/src/topicHub.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { attentionEntries } from '../server/src/sessions/status.ts'
import { workerTokenName } from '../server/src/workers/bind.ts'
import { callerIsHomeLink, isHomeLinkToken, requireHomeLink } from '../server/src/workers/homeLink.ts'
import { ToolBridges } from '../server/src/workers/toolBridge.ts'
import { pullRequestRef } from '../server/src/worktreeHandlers.ts'
import { removeDir } from './testPlatform.mjs'
import { SessionManager } from '../server/src/sessions/manager.ts'
import { builtinAgents } from './agentsHarness.mjs'

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (...args) => execFileSync('git', args, { env: gitEnv, encoding: 'utf8' })

async function setup(t) {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'trek-worker-bind-')))
  t.after(() => removeDir(dir))
  const origin = join(dir, 'origin.git')
  const repoPath = join(dir, 'repos', 'repo')
  git('init', '-q', '--bare', '-b', 'main', origin)
  git('clone', '-q', origin, repoPath)
  git('-C', repoPath, 'checkout', '-q', '-B', 'main')
  git('-C', repoPath, 'commit', '--allow-empty', '-q', '-m', 'init')
  git('-C', repoPath, 'push', '-q', '-u', 'origin', 'main')
  const configPath = join(dir, 'config.json')
  saveConfig(configPath, { serverId: 'sid', name: 'box', repos: [{ id: 'a', name: 'repo', path: repoPath }] })
  const store = new ConfigStore(configPath)
  const hub = new TopicHub()
  const summaries = []
  const projects = new ProjectState({ hub, store: { save: () => {}, remove: () => {} }, onSummariesChange: () => summaries.push(projects.list()) })
  const poller = new GitPoller({ projects, hub, registry: () => store.config.repos, onHealth: () => {} })
  t.after(() => { poller.stop(); store.close() })
  const sessions = { forgetProject() {}, forgetRepo() {}, forgetGlobal() {}, refreshAttention() {}, blockPath: () => () => {} }
  const ctx = { store, hub, subscriber: { send() {} }, projects, poller, sessions, terminal: { send() {}, bufferedAmount: () => 0 } }
  return { dir, ctx, repoPath, origin, originUrl: origin, summaries, poller }
}

test('worker.bind creates a hidden project matched by origin, and reuses it', async (t) => {
  const { ctx, repoPath, originUrl, summaries } = await setup(t)
  const bind = (repos) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos }, ctx)
  const first = await bind([{ repoId: 'hr1', origin: originUrl }, { repoId: 'hr2', origin: 'https://example.com/other.git' }])
  assert.equal(first.ok, true)
  assert.deepEqual(first.result.repos, [{ homeRepoId: 'hr1', repoId: first.result.repos[0].repoId }, { homeRepoId: 'hr2', repoId: null }])
  assert.ok(first.result.repos[0].repoId)
  const project = ctx.projects.require(first.result.projectId)
  assert.deepEqual(project.workerOf, { serverId: 'S', projectId: 'HP' })
  assert.equal(project.repositories[0].path, repoPath)
  assert.deepEqual(ctx.projects.list(), [], 'hidden from the project list')
  assert.ok(summaries.every((s) => s.length === 0), 'never listed, not even for an instant')
  const again = await bind([{ repoId: 'hr1', origin: originUrl.replace(/\.git$/, '') }])
  assert.equal(again.result.projectId, first.result.projectId, 'same workerOf → same project')
  assert.equal(ctx.projects.require(first.result.projectId).repositories.length, 1)
})

test('worker.bind gives a shared origin to the first home repo only', async (t) => {
  const { ctx, originUrl } = await setup(t)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'a', origin: originUrl }, { repoId: 'b', origin: originUrl }] }, ctx)
  assert.equal(out.ok, true)
  assert.ok(out.result.repos[0].repoId)
  assert.equal(out.result.repos[1].repoId, null)
})

test('worker.bind with no matching repo at all is BAD_REQUEST', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'x', origin: 'https://example.com/none.git' }] }, ctx)
  assert.equal(out.ok, false)
  assert.equal(out.error.code, 'BAD_REQUEST')
})

test('server.mintWorkerToken adds a named token and returns it once', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'My Mac' }, ctx)
  assert.equal(out.ok, true)
  assert.match(out.result.name, /^worker-My-Mac-[0-9a-f]{8}$/)
  assert.ok(out.result.token.length > 20)
  assert.ok(ctx.store.config.tokens.some((tk) => tk.name === out.result.name))
  assert.match(workerTokenName('!!!'), /^worker-home-[0-9a-f]{8}$/)
})

test('server.mintWorkerToken: two mints stay valid; a long name still fits', async (t) => {
  const { ctx } = await setup(t)
  const a = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'Mac' }, ctx)
  const b = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'Mac' }, ctx)
  assert.notEqual(a.result.name, b.result.name)
  const names = ctx.store.config.tokens.map((tk) => tk.name)
  assert.ok(names.includes(a.result.name) && names.includes(b.result.name))
  const long = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'x'.repeat(100) }, ctx)
  assert.equal(long.ok, true)
  assert.ok(long.result.name.length <= 64)
  assert.match(long.result.name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
})

test('worker.bind: bad repos lists and ids are BAD_REQUEST', async (t) => {
  const { ctx, originUrl } = await setup(t)
  const base = { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home' }
  const bad = async (params) => {
    const out = await dispatchV2('worker.bind', { ...base, ...params }, ctx)
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'BAD_REQUEST')
  }
  await bad({ repos: [] })
  await bad({ repos: Array.from({ length: 51 }, (_, i) => ({ repoId: `r${i}`, origin: originUrl })) })
  await bad({ repos: ['x'] })
  await bad({ repos: [{ repoId: 'x'.repeat(201), origin: originUrl }] })
  await bad({ homeProjectId: 'x'.repeat(201), repos: [{ repoId: 'x', origin: originUrl }] })
  // origin null matches nothing: BAD_REQUEST on a first bind
  await bad({ repos: [{ repoId: 'x', origin: null }] })
})

test('worker.bind reuse: adds a newly registered repo, prefers the project’s own repo, and survives no matches', async (t) => {
  const { ctx, dir, origin, originUrl, repoPath } = await setup(t)
  const bind = (repos) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos }, ctx)
  const first = await bind([{ repoId: 'h1', origin: originUrl }])
  assert.equal(first.ok, true)
  // A second registered clone of the same origin, registered ahead of the first.
  const second = join(dir, 'repos', 'second')
  git('clone', '-q', origin, second)
  ctx.store.update((c) => { c.repos.unshift({ id: 'b', name: 'second', path: second }) })
  const reused = await bind([{ repoId: 'h1', origin: originUrl }])
  assert.equal(reused.result.projectId, first.result.projectId)
  assert.equal(reused.result.repos[0].repoId, first.result.repos[0].repoId, 'the project’s own repo wins')
  assert.equal(ctx.projects.require(first.result.projectId).repositories[0].path, repoPath)
  // A different home repo with another origin, now registered: added to the project.
  const third = join(dir, 'repos', 'third')
  const thirdOrigin = join(dir, 'third.git')
  git('init', '-q', '--bare', '-b', 'main', thirdOrigin)
  git('clone', '-q', thirdOrigin, third)
  ctx.store.update((c) => { c.repos.push({ id: 'c', name: 'third', path: third }) })
  const added = await bind([{ repoId: 'h1', origin: originUrl }, { repoId: 'h2', origin: thirdOrigin }])
  assert.ok(added.result.repos[1].repoId)
  assert.equal(ctx.projects.require(first.result.projectId).repositories.length, 2)
  // No match at all on a reused bind still succeeds, every repoId null.
  const none = await bind([{ repoId: 'h9', origin: 'https://example.com/none.git' }])
  assert.equal(none.ok, true)
  assert.deepEqual(none.result.repos, [{ homeRepoId: 'h9', repoId: null }])
})

test('project.list leaves the hidden project out; move.candidates skips it', async (t) => {
  const { ctx, originUrl } = await setup(t)
  const bound = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'h', origin: originUrl }] }, ctx)
  assert.equal(bound.ok, true)
  const list = await dispatchV2('project.list', {}, ctx)
  assert.deepEqual(list.result, [])
  const cands = await dispatchV2('move.candidates', { origin: originUrl, branch: 'feat' }, ctx)
  assert.equal(cands.ok, true)
  assert.deepEqual(cands.result, [])
})

test('worktree.create in a worker project refuses a refspec-shaped branch and creates no ref', async (t) => {
  const { ctx, originUrl, repoPath } = await setup(t)
  const bound = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'h', origin: originUrl }] }, ctx)
  const out = await dispatchV2('worktree.create', { projectId: bound.result.projectId, repoId: bound.result.repos[0].repoId, branch: 'a:refs/heads/b', createBranch: false }, ctx)
  assert.equal(out.ok, false)
  assert.equal(out.error.code, 'BAD_REQUEST')
  assert.equal(git('-C', repoPath, 'branch', '--list', 'b').trim(), '')
})

test('worktree.create in a normal project does not fetch', async (t) => {
  const { ctx, dir, originUrl, repoPath, poller } = await setup(t)
  const other = join(dir, 'other')
  git('clone', '-q', originUrl, other)
  git('-C', other, 'checkout', '-q', '-b', 'feat-y')
  git('-C', other, 'commit', '--allow-empty', '-q', '-m', 'y')
  git('-C', other, 'push', '-q', 'origin', 'feat-y')
  const made = await dispatchV2('project.create', { name: 'P', repositories: [{ path: repoPath }] }, ctx)
  await poller.refresh(repoPath)
  const repoId = ctx.projects.require(made.result.projectId).repositories[0].id
  await dispatchV2('worktree.create', { projectId: made.result.projectId, repoId, branch: 'feat-y', createBranch: false }, ctx)
  assert.equal(git('-C', repoPath, 'branch', '-r', '--list', 'origin/feat-y').trim(), '', 'origin/feat-y was never fetched')
})

test('attention leaves out workerOf projects', () => {
  const p = { id: 'wp', name: 'w', settings: {}, globalSessions: [], workerOf: { serverId: 'S', projectId: 'HP' }, repositories: [{ id: 'r', name: 'r', path: '/r', branchData: {}, worktrees: [
    { id: 'w1', name: 'b', path: '/b', isMain: false, loaded: true, sessions: [{ id: 's', title: 't', llm: { provider: 'claude' }, status: 'attention', queue: [] }] }
  ] }] }
  assert.deepEqual(attentionEntries([p], new Map(), () => 1), [])
})

test('server.load answers this server’s load', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('server.load', {}, ctx)
  assert.equal(out.ok, true)
  assert.equal(out.result.runningAgents, 0)
  assert.ok(out.result.cpus >= 1)
})

test('worktree.create in a worker project fetches a branch that exists only on origin', async (t) => {
  const { ctx, dir, originUrl, poller, repoPath } = await setup(t)
  const other = join(dir, 'other')
  git('clone', '-q', originUrl, other)
  git('-C', other, 'checkout', '-q', '-b', 'feat-x')
  git('-C', other, 'commit', '--allow-empty', '-q', '-m', 'x')
  git('-C', other, 'push', '-q', 'origin', 'feat-x')
  const bound = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr1', origin: originUrl }] }, ctx)
  assert.equal(bound.ok, true)
  await poller.refresh(repoPath)
  const out = await dispatchV2('worktree.create', { projectId: bound.result.projectId, repoId: bound.result.repos[0].repoId, branch: 'feat-x', createBranch: false }, ctx)
  assert.equal(out.ok, true, JSON.stringify(out))
  const repo = ctx.projects.require(bound.result.projectId).repositories[0]
  const created = repo.worktrees.find((w) => !w.isMain)
  assert.ok(created)
  assert.equal(git('-C', created.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feat-x')
})

/** A SessionManager on the worker (fake ptys), so session.start runs as on a real worker. */
function withSessions(t, ctx) {
  const spawned = []
  const spawner = (opts) => {
    const proc = { opts, onData() {}, onExit(cb) { proc.exitCb = cb }, write() {}, resize() {}, pause() {}, resume() {}, kill() { setImmediate(() => proc.exitCb?.(129)) } }
    spawned.push(proc)
    return proc
  }
  const sessions = new SessionManager({ projects: ctx.projects, store: ctx.store, hub: ctx.hub, spawner, agents: builtinAgents(), now: () => 1_000, schedule: () => ({ cancel() {} }), platform: 'linux' })
  t.after(() => sessions.stopAll())
  return { ctx: { ...ctx, sessions }, sessions, spawned }
}

test("worker.bind stores home's session settings in the hidden project, replacing them on each bind", async (t) => {
  const base = await setup(t)
  const { ctx, sessions, spawned } = withSessions(t, base.ctx)
  const bind = (settings) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], settings }, ctx)
  const types = [{ id: 'rev', name: 'Review', systemPrompt: 'look closely' }]
  const first = await bind({ sessionTypes: types, llmDefault: { provider: 'codex' }, sessionSystemPrompt: 'shared', plugins: { codex: { enabled: true }, linear: { enabled: true } } })
  assert.equal(first.ok, true, JSON.stringify(first))
  const projectId = first.result.projectId
  const settings = () => ctx.projects.require(projectId).settings
  assert.deepEqual(settings().sessionTypes, types)
  assert.deepEqual(settings().llmDefault, { provider: 'codex' })
  assert.equal(settings().sessionSystemPrompt, 'shared')
  assert.deepEqual(settings().plugins, { codex: { enabled: true } }, "only agents' plugins are taken")

  // session.start with home's session type on the worker's checkout
  const main = ctx.projects.require(projectId).repositories[0].worktrees[0]
  const started = sessions.start({ projectId, worktreeId: main.id, sessionTypeId: 'rev', cols: 80, rows: 24 })
  const session = ctx.projects.require(projectId).repositories[0].worktrees[0].sessions.find((x) => x.id === started.sessionId)
  assert.equal(session.sessionTypeId, 'rev')
  assert.equal(session.title, 'Review')
  assert.equal(session.llm.provider, 'codex', "home's default agent")
  assert.equal(spawned.length, 1)

  // A setting the worker keeps for itself stays; the synced ones follow home's (absent → removed).
  ctx.projects.apply(projectId, (d) => {
    d.settings = { ...d.settings, audioAlerts: true }
  })
  const second = await bind({ llmDefault: { provider: 'claude' } })
  assert.equal(second.ok, true)
  assert.equal(settings().sessionTypes, undefined)
  assert.equal(settings().sessionSystemPrompt, undefined)
  assert.equal(settings().plugins, undefined)
  assert.deepEqual(settings().llmDefault, { provider: 'claude' })
  assert.equal(settings().audioAlerts, true)
  // No settings at all (an older home): nothing changes.
  await bind(undefined)
  assert.deepEqual(settings().llmDefault, { provider: 'claude' })
})

test('worker.bind validates the synced settings: a bad session type or value is left out, a non-object is BAD_REQUEST', async (t) => {
  const base = await setup(t)
  const withAgents = withSessions(t, base.ctx)
  // As a server with plugins: a session type's agent must be one of this server's.
  const known = new Set(withAgents.sessions.agentRegistry.all().map((a) => a.id))
  const ctx = { ...withAgents.ctx, plugins: { settingRules: { kind: () => undefined, check: () => null, knownAgent: (id) => known.has(id) } } }
  const bind = (settings) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], settings }, ctx)
  const out = await bind({ sessionTypes: [{ id: 'ok', name: 'Fine', systemPrompt: '' }, { id: 'x', name: 'Nope', systemPrompt: '', llm: { provider: 'nosuch' } }, 'junk'], llmDefault: 'claude', sessionSystemPrompt: 5 })
  assert.equal(out.ok, true)
  const settings = ctx.projects.require(out.result.projectId).settings
  assert.deepEqual(settings.sessionTypes.map((x) => x.id), ['ok'])
  assert.equal(settings.llmDefault, undefined)
  assert.equal(settings.sessionSystemPrompt, undefined)
  const bad = await bind('nope')
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'BAD_REQUEST')
})

test('server.mintWorkerToken logs who minted it, never the token', async (t) => {
  const { ctx } = await setup(t)
  const log = t.mock.method(console, 'log', () => {})
  const out = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'Mac' }, { ...ctx, tokenName: 'laptop' })
  const lines = log.mock.calls.map((c) => c.arguments.join(' '))
  assert.ok(lines.includes(`[auth] minted worker token "${out.result.name}" by token "laptop"`), lines.join('\n'))
  assert.ok(lines.every((l) => !l.includes(out.result.token)))
})

/** worker.bind from one connection (`conn1`) with home's tools: a ToolBridges and a recording event sender. */
function withBridges(ctx, caller = 'conn1') {
  const sent = []
  const toolBridges = new ToolBridges({ callMs: 1000, newId: () => `call${sent.length + 1}` })
  return { ctx: { ...ctx, toolBridges, caller, sendEvent: (event, payload) => sent.push({ event, payload }) }, toolBridges, sent }
}
const HOME_TOOLS = [{ name: 'list_tasks', description: 'd', inputSchema: { type: 'object' } }]

test("worker.bind with homeTools bridges the project's MCP to the binding connection", async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges, sent } = withBridges(base.ctx)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS, homeInstructions: 'hi' }, ctx)
  assert.equal(out.ok, true, JSON.stringify(out))
  const projectId = out.result.projectId
  const bridged = toolBridges.context(projectId)
  assert.deepEqual(bridged.tools, HOME_TOOLS)
  assert.equal(bridged.instructions, 'hi')
  const call = bridged.call('list_tasks', { a: 1 })
  assert.deepEqual(sent, [{ event: 'worker.toolCall', payload: { projectId, callId: 'call1', tool: 'list_tasks', args: { a: 1 } } }])
  const answered = await dispatchV2('worker.toolResult', { projectId, callId: 'call1', result: { tasks: [] } }, ctx)
  assert.deepEqual(answered, { ok: true, result: null })
  assert.deepEqual(await call, { tasks: [] })
})

test('worker.bind: homeInstructions is cut to 64 KiB, a non-string is empty', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const bind = (homeInstructions) => dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS, homeInstructions }, ctx)
  const out = await bind('x'.repeat(70 * 1024))
  assert.equal(toolBridges.context(out.result.projectId).instructions.length, 64 * 1024)
  await bind(5)
  assert.equal(toolBridges.context(out.result.projectId).instructions, '')
})

test('worker.bind without homeTools (an older home) bridges nothing', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }] }, ctx)
  assert.equal(out.ok, true)
  assert.equal(toolBridges.has(out.result.projectId), false)
})

test('worker.bind with invalid homeTools is BAD_REQUEST and creates no project', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  for (const homeTools of ['x', [{ name: '', description: 'd', inputSchema: {} }], [{ name: 'a', description: 'd', inputSchema: [] }]]) {
    const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools }, ctx)
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'BAD_REQUEST')
  }
  assert.equal([...ctx.projects.all()].length, 0, 'nothing created')
  // A reused project keeps its bridge when a later bind is refused.
  const good = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS }, ctx)
  const refused = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: 'x', settings: { sessionSystemPrompt: 'changed' } }, ctx)
  assert.equal(refused.ok, false)
  assert.deepEqual(toolBridges.context(good.result.projectId).tools, HOME_TOOLS)
  assert.equal(ctx.projects.require(good.result.projectId).settings.sessionSystemPrompt, undefined, 'settings untouched')
})

test('worker.toolResult answers only an open call of the same connection, in a worker project', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS }, ctx)
  const projectId = out.result.projectId
  const call = toolBridges.context(projectId).call('list_tasks', {})
  const other = await dispatchV2('worker.toolResult', { projectId, callId: 'call1', result: 1 }, { ...ctx, caller: 'conn2' })
  assert.equal(other.ok, false)
  assert.equal(other.error.code, 'BAD_REQUEST')
  assert.match(other.error.message, /no such call on this connection/)
  const unknown = await dispatchV2('worker.toolResult', { projectId, callId: 'nope', result: 1 }, ctx)
  assert.equal(unknown.error.code, 'BAD_REQUEST')
  // A normal project, or none at all: NOT_FOUND.
  const made = await dispatchV2('project.create', { name: 'P', repositories: [{ path: base.repoPath }] }, ctx)
  const normal = await dispatchV2('worker.toolResult', { projectId: made.result.projectId, callId: 'call1', result: 1 }, ctx)
  assert.equal(normal.error.code, 'NOT_FOUND')
  const missing = await dispatchV2('worker.toolResult', { projectId: 'nosuch', callId: 'call1', result: 1 }, ctx)
  assert.equal(missing.error.code, 'NOT_FOUND')
  // Bad shapes: both, neither, a bad error, a long id.
  for (const bad of [
    { projectId, callId: 'call1', result: 1, error: { code: 'X', message: 'm' } },
    { projectId, callId: 'call1', error: 'boom' },
    { projectId, callId: 'call1', error: { code: 5, message: 'm' } },
    { projectId, callId: 'call1', error: { code: 'X'.repeat(65), message: 'm' } },
    { projectId, callId: 'call1', error: { code: 'X', message: 'm'.repeat(4097) } },
    { projectId, callId: 'x'.repeat(201), result: 1 }
  ]) {
    const r = await dispatchV2('worker.toolResult', bad, ctx)
    assert.equal(r.ok, false, JSON.stringify(bad).slice(0, 80))
    assert.equal(r.error.code, 'BAD_REQUEST')
  }
  // An error answer fails the call with home's code and message.
  const errored = await dispatchV2('worker.toolResult', { projectId, callId: 'call1', error: { code: 'NOT_FOUND', message: 'no task' } }, ctx)
  assert.deepEqual(errored, { ok: true, result: null })
  await assert.rejects(call, (err) => err.code === 'NOT_FOUND' && err.message === 'no task')
})

test('worker.toolResult with neither result nor error answers with a null result', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS }, ctx)
  const projectId = out.result.projectId
  const call = toolBridges.context(projectId).call('list_tasks', {})
  const answered = await dispatchV2('worker.toolResult', { projectId, callId: 'call1' }, ctx)
  assert.deepEqual(answered, { ok: true, result: null })
  assert.equal(await call, null)
})

test('a re-bind without homeTools removes the bridge', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const args = { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }] }
  const out = await dispatchV2('worker.bind', { ...args, homeTools: HOME_TOOLS }, ctx)
  assert.equal(toolBridges.has(out.result.projectId), true)
  const again = await dispatchV2('worker.bind', args, ctx)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.result.projectId, out.result.projectId)
  assert.equal(toolBridges.has(out.result.projectId), false)
})

test('worker.bind saves workerOf.bridged with homeTools (kept through a save and load); a bind without them clears it', async (t) => {
  const base = await setup(t)
  const { ctx } = withBridges(base.ctx)
  const args = { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }] }
  const out = await dispatchV2('worker.bind', { ...args, homeTools: HOME_TOOLS }, ctx)
  const projectId = out.result.projectId
  assert.deepEqual(ctx.projects.require(projectId).workerOf, { serverId: 'S', projectId: 'HP', bridged: true })
  // Saved to disk and read back (a restart): the flag stays.
  const files = new ProjectStore(join(base.dir, 'projects'), { debounceMs: 0 })
  files.save(ctx.projects.require(projectId))
  files.flush()
  assert.deepEqual(new ProjectStore(join(base.dir, 'projects')).loadAll()[0].workerOf, { serverId: 'S', projectId: 'HP', bridged: true })
  files.close()
  const again = await dispatchV2('worker.bind', args, ctx)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.deepEqual(ctx.projects.require(projectId).workerOf, { serverId: 'S', projectId: 'HP' })
})

test('after a restart (no binding in memory) a project bound with homeTools serves no tools and calls say home is not connected', async () => {
  const fresh = new ToolBridges()
  assert.equal(fresh.context('P'), undefined, 'never bridged: the worker\'s own MCP')
  assert.equal(fresh.context('P', { bridged: false }), undefined)
  const waiting = fresh.context('P', { bridged: true })
  assert.deepEqual(waiting.tools, [])
  assert.equal(waiting.callsUnlisted, true, 'a call for a tool listed before the restart is "not connected", not unknown')
  assert.match(waiting.instructions, /home server is not connected/)
  await assert.rejects(waiting.call('create_worktree', {}), (e) => e.code === 'NOT_CONNECTED' && e.message === 'the home server is not connected: its tools are not available now')
  // Home binds again: its tools.
  fresh.bind('P', { caller: 'c', send: () => true }, HOME_TOOLS, 'hi')
  assert.deepEqual(fresh.context('P', { bridged: true }).tools, HOME_TOOLS)
})

test('project.delete forgets a worker project\'s bridge', async (t) => {
  const base = await setup(t)
  const { ctx, toolBridges } = withBridges(base.ctx)
  const out = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr', origin: base.originUrl }], homeTools: HOME_TOOLS }, ctx)
  assert.equal(toolBridges.has(out.result.projectId), true)
  const deleted = await dispatchV2('project.delete', { projectId: out.result.projectId }, ctx)
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  assert.equal(toolBridges.has(out.result.projectId), false)
})

test('2c-2a: server.mintWorkerToken marks its token as the home link; only that token is the home link', async (t) => {
  const { ctx } = await setup(t)
  const out = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'My Mac' }, ctx)
  const entry = ctx.store.config.tokens.find((tk) => tk.name === out.result.name)
  assert.equal(entry.homeLink, true)
  assert.equal(callerIsHomeLink({ store: ctx.store, tokenName: out.result.name }), true)
  assert.equal(callerIsHomeLink({ store: ctx.store, tokenName: 'default' }), false, 'another token')
  assert.equal(callerIsHomeLink({ store: ctx.store }), false, 'no token (an MCP tool)')
  assert.equal(callerIsHomeLink({ store: ctx.store, tokenName: 'worker-gone-0123abcd' }), false, 'a revoked one')
  assert.throws(() => requireHomeLink({ store: ctx.store, tokenName: 'default' }, 'run commands'),
    (err) => err.code === 'UNAUTHORIZED' && err.message === 'only the home server this worker is attached to can run commands here')
  requireHomeLink({ store: ctx.store, tokenName: out.result.name }, 'run commands')
})

test('2c-2a: a token minted before 2c-2a (the mint name shape, no mark) is the home link; other names are not', () => {
  assert.equal(isHomeLinkToken({ name: 'worker-My-Mac-0123abcd', hash: 'h', createdAt: 'x' }), true)
  assert.equal(isHomeLinkToken({ name: 'worker-home-0123abcd', hash: 'h', createdAt: 'x' }), true)
  assert.equal(isHomeLinkToken({ name: 'laptop', hash: 'h', createdAt: 'x', homeLink: true }), true)
  for (const name of ['laptop', 'default', 'worker-x', 'worker-x-0123abc', 'worker-x-0123abcdz', 'xworker-a-0123abcd']) {
    assert.equal(isHomeLinkToken({ name, hash: 'h', createdAt: 'x' }), false, name)
  }
})

test("2c-2a: worktree.create {fromPrRef} from home's link checks the PR head out with plain git; anything else is refused", async (t) => {
  const { ctx, dir, originUrl, poller, repoPath } = await setup(t)
  const other = join(dir, 'other')
  git('clone', '-q', originUrl, other)
  git('-C', other, 'checkout', '-q', '-b', 'contrib')
  git('-C', other, 'commit', '--allow-empty', '-q', '-m', 'the PR head')
  git('-C', other, 'push', '-q', 'origin', 'contrib:refs/pull/7/head')
  const head = git('-C', other, 'rev-parse', 'HEAD').trim()
  const minted = await dispatchV2('server.mintWorkerToken', { homeServerId: 'S', homeName: 'Home' }, ctx)
  const bound = await dispatchV2('worker.bind', { homeServerId: 'S', homeProjectId: 'HP', homeProjectName: 'Home', repos: [{ repoId: 'hr1', origin: originUrl }] }, ctx)
  await poller.refresh(repoPath)
  const ids = { projectId: bound.result.projectId, repoId: bound.result.repos[0].repoId }
  const home = { ...ctx, tokenName: minted.result.name }
  const create = (p, c = home) => dispatchV2('worktree.create', { ...ids, branch: 'pr/7', createBranch: false, fromPrRef: { number: 7, ref: 'refs/pull/7/head' }, ...p }, c)
  const other1 = await create({}, { ...ctx, tokenName: 'laptop' })
  assert.deepEqual([other1.ok, other1.error.code, other1.error.message], [false, 'UNAUTHORIZED', 'only the home server this worker is attached to can check out pull requests here'])
  assert.equal((await create({ fromPrRef: { number: 7, ref: 'refs/pull/7/head:refs/heads/main' } })).error.code, 'BAD_REQUEST', 'a refspec')
  assert.equal((await create({ fromPrRef: { number: 7, ref: 'refs/../x' } })).error.code, 'BAD_REQUEST')
  assert.equal((await create({ fromPrRef: { number: 0, ref: 'refs/pull/7/head' } })).error.code, 'BAD_REQUEST')
  assert.equal((await create({ fromPrRef: 'refs/pull/7/head' })).error.code, 'BAD_REQUEST')
  assert.equal((await create({ fromPr: 7 })).error.message, 'pass fromPr or fromPrRef, not both')
  assert.equal((await create({ createBranch: true })).error.code, 'BAD_REQUEST')
  const out = await create({})
  assert.equal(out.ok, true, JSON.stringify(out))
  const created = ctx.projects.require(ids.projectId).repositories[0].worktrees.find((w) => !w.isMain)
  assert.deepEqual([git('-C', created.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), git('-C', created.path, 'rev-parse', 'HEAD').trim()], ['pr/7', head])
})

test('2c-2a: pullRequestRef: the ref of prUrl\'s owner, else the only provider; a mismatch or no provider is BAD_REQUEST', () => {
  const ex = { id: 'example', owns: (u) => u.startsWith('https://code.example/'), parse: (u) => (u.startsWith('https://code.example/') ? { url: u, number: Number(u.split('/').pop()), label: `!${u.split('/').pop()}` } : null), fetchRef: (n) => `refs/example/${n}` }
  assert.deepEqual(pullRequestRef([ex], 5, 'https://code.example/app/pr/5'), { number: 5, ref: 'refs/example/5' })
  assert.deepEqual(pullRequestRef([ex], 5, undefined), { number: 5, ref: 'refs/example/5' })
  const code = (fn) => { try { fn(); return 'none' } catch (err) { return `${err.code}: ${err.message}` } }
  assert.equal(code(() => pullRequestRef([ex], 6, 'https://code.example/app/pr/5')), 'BAD_REQUEST: prUrl is pull request !5, not #6')
  assert.equal(code(() => pullRequestRef([], 5, undefined)), 'BAD_REQUEST: no single pull request provider is on in this project: pass prUrl')
  assert.equal(code(() => pullRequestRef([ex], 0, undefined)), 'BAD_REQUEST: fromPr must be a positive integer')
  assert.match(code(() => pullRequestRef([{ ...ex, fetchRef: () => 'refs/x:refs/heads/main' }], 5, undefined)), /^TOOL_ERROR: pull request provider example gave no usable ref for #5/)
})
