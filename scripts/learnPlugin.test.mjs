// scripts/learnPlugin.test.mjs — the learn plugin's server half: learn.* handlers, its MCP tools (only a running
// Learn session writes knowledge, only a running suggestion session suggests), registration after github, the bot's tiers for its tools, and its tools
// listed over trek-dev only in projects where it is on (it is off by default).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { learnServerPlugin } from '../plugins/learn/server/index.ts'
import { BUILTIN_SERVER_PLUGINS } from '../plugins/builtin.server.ts'
import { NEVER_TOOLS } from '../src/host/bot/policy.ts'
import { pluginError } from '../src/shared/plugins/server.ts'
import { createPluginRegistry } from '../server/src/plugins/registry.ts'
import { mcpContext } from '../server/src/plugins/mcp.ts'
import { handleMcpBody } from '../server/src/mcp/protocol.ts'
import { MCP_TOOLS } from '../server/src/mcp/tools.ts'
import { isCoreMethod } from '../server/src/v2.ts'

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-plugin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A fake host for setup() (campsitePlugin.test.mjs style), with the session methods.
function fakeHost(dir, { enabled = true, sessionOf, startGlobalSession, emitted = [], added = [] } = {}) {
  writeFileSync(join(dir, 't1.jsonl'), 'raw')
  return {
    id: 'learn',
    dataFile: (n) => join(dir, n),
    isEnabled: () => enabled,
    emit: (projectId, event, payload) => (emitted.push([projectId, event, payload]), 0),
    onActivity: () => () => {},
    session: sessionOf ?? ((_p, t) => ({ sessionId: t, global: true, worktreeId: null })),
    worktree: (_p, id) => ({ id, repoId: 'r1', repoPath: '/repo', path: '/wt', branch: 'feat/x', present: true }),
    worktreeSessions: () => [{ terminalId: 't1', agentSessionId: 't1', provider: 'claude', title: 'One', startedAt: null, live: true }],
    agentTranscript: async () => ({ provider: 'claude', file: join(dir, 't1.jsonl'), digest: (t) => t }),
    startGlobalSession: startGlobalSession ?? (() => ({ terminalId: 'learn-1' })),
    projectFlow: () => ({ quickButtons: { worktree: [], global: [] }, sessionTypes: [], automations: [], workflows: [], tasks: [] }),
    addWorkflow: async (projectId, w) => (added.push(['workflow', projectId, w]), { id: 'wf1', name: w.name, steps: w.nodes?.length ?? 0, problems: [] }),
    addQuickButton: async (projectId, p) => (added.push(['quick-button', projectId, p]), { id: 'qb1' }),
    addAutomation: async (projectId, p) => (added.push(['automation', projectId, p]), { id: 'au1' }),
    addSessionType: async (projectId, p) => (added.push(['session-type', projectId, p]), { id: 'st1' }),
    addTask: async (projectId, p) => (added.push(['task', projectId, p]), { id: 'tk1' }),
    log: { info() {}, warn() {} }
  }
}
const setup = (t, host) => {
  const instance = learnServerPlugin.setup(host)
  t.after(() => instance.dispose?.())
  return instance
}
const call = (instance, name, args, projectId = 'p1') => instance.mcpTools.find((tool) => tool.definition.name === name).call(args, { projectId })

test('tools: only the Learn session writes; reads find what it wrote; finish marks learned', async (t) => {
  const emitted = []
  const instance = setup(t, fakeHost(tempDir(t), { emitted }))
  assert.deepEqual(instance.mcpTools.map((tool) => tool.definition.name).sort(), ['finish_learning', 'finish_suggesting', 'get_knowledge', 'list_suggestions', 'save_knowledge', 'search_knowledge', 'suggest_improvement'])
  assert.match(instance.mcpInstructions, /search_knowledge/)
  await assert.rejects(async () => call(instance, 'save_knowledge', { terminalId: 'other', kind: 'decision', title: 'T', body: 'B' }), (e) => e.code === 'BAD_REQUEST' && /Learn session/.test(e.message))
  await assert.rejects(async () => call(instance, 'finish_learning', { terminalId: 'other', summary: 'x' }), (e) => e.code === 'BAD_REQUEST' && /Learn session/.test(e.message))
  const started = await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  assert.equal(started.started, true)
  const saved = await call(instance, 'save_knowledge', { terminalId: 'learn-1', kind: 'decision', title: 'Use sqlite', body: 'One binary.', tags: ['db'], paths: ['src/db.ts'] })
  assert.equal(saved.created, true)
  assert.deepEqual(emitted.at(-1), ['p1', 'changed', { projectId: 'p1' }], 'save_knowledge tells open windows')
  const before = emitted.length
  // An update by the same pass counts once, by its latest kind
  await call(instance, 'save_knowledge', { terminalId: 'learn-1', id: saved.id, kind: 'decision', title: 'Use sqlite', body: 'One binary, no daemon.' })
  // A Learn session can't set an entry's status itself
  await call(instance, 'save_knowledge', { terminalId: 'learn-1', id: saved.id, kind: 'decision', title: 'Use sqlite', body: 'One binary, no daemon.', status: 'superseded' })
  assert.equal(emitted.length, before + 2, 'each save_knowledge emits changed')
  const found = await call(instance, 'search_knowledge', { query: 'sqlite' })
  assert.deepEqual(found.map((r) => r.id), [saved.id])
  await assert.rejects(async () => call(instance, 'search_knowledge', { query: 'x', kind: 'idea' }), (e) => e.code === 'BAD_REQUEST')
  const got = await call(instance, 'get_knowledge', { id: saved.id })
  assert.deepEqual([got.title, got.status, got.tags, got.sources[0].sessionId, got.sources[0].branch], ['Use sqlite', 'active', ['db'], 't1', 'feat/x'])
  await assert.rejects(async () => call(instance, 'get_knowledge', { id: 'nope' }), (e) => e.code === 'NOT_FOUND')
  assert.deepEqual(await call(instance, 'finish_learning', { terminalId: 'learn-1', summary: 'ok' }), { decisions: 1, conventions: 0, sessions: 1 })
  const again = await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  assert.deepEqual(again, { started: false, reason: 'nothing-new', skipped: [] })
})

test('get_knowledge names the entry that superseded it', async (t) => {
  const instance = setup(t, fakeHost(tempDir(t)))
  const ctx = { projectId: 'p1', caller: '' }
  const old = await instance.handlers.save({ projectId: 'p1', entry: { kind: 'decision', title: 'Use npm', body: 'B' } }, ctx)
  await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, ctx)
  const replaced = await call(instance, 'save_knowledge', { terminalId: 'learn-1', supersedes: old.id, kind: 'decision', title: 'Use pnpm', body: 'Faster.' })
  const got = await call(instance, 'get_knowledge', { id: old.id })
  assert.deepEqual([got.status, got.supersededBy, got.supersededByTitle], ['superseded', replaced.id, 'Use pnpm'])
})

test('handlers: list/get/save/delete/status/forget; off in the project is refused', async (t) => {
  const emitted = []
  const instance = setup(t, fakeHost(tempDir(t), { emitted }))
  const ctx = { projectId: 'p1', caller: '' }
  const { id } = await instance.handlers.save({ projectId: 'p1', entry: { kind: 'convention', title: 'No docker', body: 'In tests.', tags: ['tests', 'ci'] } }, ctx)
  assert.deepEqual((await instance.handlers.list({ projectId: 'p1' }, ctx)).entries.map((e) => e.id), [id])
  assert.deepEqual((await instance.handlers.list({ projectId: 'p1', query: 'docker' }, ctx)).entries.map((e) => e.id), [id])
  assert.deepEqual((await instance.handlers.list({ projectId: 'p1', kind: 'decision' }, ctx)).entries, [])
  await assert.rejects(async () => instance.handlers.list({ projectId: 'p1', kind: 'idea' }, ctx), (e) => e.code === 'BAD_REQUEST' && /kind/.test(e.message))
  assert.deepEqual((await instance.handlers.list({ projectId: 'p1', tag: 'CI' }, ctx)).entries.map((e) => e.id), [id])
  assert.equal((await instance.handlers.get({ projectId: 'p1', id }, ctx)).title, 'No docker')
  // The Settings view's save replaces the lists (a tag can be removed)
  await instance.handlers.save({ projectId: 'p1', entry: { id, kind: 'convention', title: 'No docker', body: 'In tests.', tags: ['tests'] } }, ctx)
  assert.deepEqual((await instance.handlers.get({ projectId: 'p1', id }, ctx)).tags, ['tests'])
  await assert.rejects(async () => instance.handlers.get({ projectId: 'p1', id: 'nope' }, ctx), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(async () => instance.handlers.save({ projectId: 'p1', entry: { kind: 'idea', title: 'T', body: 'B' } }, ctx), (e) => e.code === 'BAD_REQUEST')
  assert.deepEqual(await instance.handlers.status({ projectId: 'p1' }, ctx), { running: [] })
  await instance.handlers.delete({ projectId: 'p1', id }, ctx)
  assert.deepEqual((await instance.handlers.list({ projectId: 'p1' }, ctx)).entries, [])
  await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, ctx)
  assert.deepEqual(await instance.handlers.status({ projectId: 'p1' }, ctx), { running: [{ worktreeId: 'w1', terminalId: 'learn-1', mode: 'learn' }] })
  // forget counts the worktree's sessions it actually un-learned: t1 is not learned yet
  assert.deepEqual(await instance.handlers.forget({ projectId: 'p1', worktreeId: 'w1' }, ctx), { forgotten: 0 })
  await call(instance, 'finish_learning', { terminalId: 'learn-1', summary: 'ok' })
  const n = emitted.length
  assert.deepEqual(await instance.handlers.forget({ projectId: 'p1', worktreeId: 'w1' }, ctx), { forgotten: 1 })
  assert.deepEqual(emitted.slice(n), [['p1', 'changed', { projectId: 'p1' }]], 'forget tells open windows')
  assert.equal((await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, ctx)).started, true, 'forgotten sessions can be learned again')
  await assert.rejects(async () => instance.handlers.start({ projectId: 'p1' }, ctx), (e) => e.code === 'BAD_REQUEST' && /worktreeId/.test(e.message))
  const off = setup(t, fakeHost(tempDir(t), { enabled: false }))
  await assert.rejects(async () => off.handlers.list({ projectId: 'p1' }, ctx), (e) => e.code === 'BAD_REQUEST' && /off/.test(e.message))
})

test('learn.list with a query returns up to 200 matches; search_knowledge stays at 50', async (t) => {
  const instance = setup(t, fakeHost(tempDir(t)))
  const ctx = { projectId: 'p1', caller: '' }
  for (let i = 0; i < 210; i++) await instance.handlers.save({ projectId: 'p1', entry: { kind: 'decision', title: `sqlite ${i}`, body: 'B' } }, ctx)
  assert.equal((await instance.handlers.list({ projectId: 'p1', query: 'sqlite' }, ctx)).entries.length, 200)
  assert.equal((await call(instance, 'search_knowledge', { query: 'sqlite', limit: 500 })).length, 50)
})

test("learn.start: a server that can't start sessions is a TOOL_ERROR, not NOT_CONFIGURED", async (t) => {
  const instance = setup(t, fakeHost(tempDir(t), { startGlobalSession: () => { throw pluginError('NOT_CONFIGURED', 'This server runs no sessions') } }))
  await assert.rejects(
    async () => instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' }),
    (e) => e.code === 'TOOL_ERROR' && e.message === "This server can't start sessions: This server runs no sessions"
  )
  // Other errors pass through as they are
  const busy = setup(t, fakeHost(tempDir(t), { startGlobalSession: () => { throw pluginError('CONFLICT', 'busy') } }))
  await assert.rejects(async () => busy.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' }), (e) => e.code === 'CONFLICT')
})

test('learn.start: runs the transcripts\' agent with the pass\'s digest folder and the worktree as extra folders; no MCP agent is a TOOL_ERROR', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const instance = setup(t, fakeHost(dir, { startGlobalSession: (_p, p) => { calls.push(p); return { terminalId: 'learn-1' } } }))
  await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  assert.equal(calls[0].provider, 'claude')
  assert.equal(calls[0].addDirs.length, 2)
  assert.ok(calls[0].addDirs[0].startsWith(join(dir, 'digests', 'p1')) && calls[0].addDirs[0] !== join(dir, 'digests', 'p1'), calls[0].addDirs[0])
  assert.equal(calls[0].addDirs[1], '/wt')
  const noMcp = setup(t, fakeHost(tempDir(t), { startGlobalSession: () => { throw pluginError('TOOL_ERROR', "No agent with Trek's MCP tools is on in this project") } }))
  await assert.rejects(async () => noMcp.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' }), (e) => e.code === 'TOOL_ERROR' && /MCP/.test(e.message))
})

test('registered right after github; bot: writes never', () => {
  const ids = BUILTIN_SERVER_PLUGINS.map((p) => p.manifest.id)
  assert.equal(ids.indexOf('learn'), ids.indexOf('github') + 1)
  assert.ok(NEVER_TOOLS.has('save_knowledge') && NEVER_TOOLS.has('finish_learning'))
  assert.ok(['list_suggestions', 'suggest_improvement', 'finish_suggesting'].every((t) => NEVER_TOOLS.has(t)))
})

test('learn MCP: its tools are listed over trek-dev only where Learn is on (off by default)', async (t) => {
  const dir = tempDir(t)
  const project = (id, plugins) => ({ id, name: id, settings: plugins ? { plugins } : {}, globalSessions: [], repositories: [{ id: 'r', path: '/r', worktrees: [{ id: 'w', path: '/r', branch: 'main', sessions: [] }] }] })
  const projects = { on: project('on', { learn: { enabled: true } }), off: project('off') }
  const registry = createPluginRegistry({
    plugins: [learnServerPlugin],
    secretsFile: join(dir, 'secrets.json'),
    dataDir: join(dir, 'data'),
    hub: { emit: () => 1, eventSubscriberCount: () => 1 },
    projects: { require: (id) => { if (!Object.hasOwn(projects, id)) throw Object.assign(new Error(`No project with id "${id}"`), { code: 'NOT_FOUND' }); return projects[id] }, all: () => Object.values(projects) },
    isCoreMethod,
    coreToolNames: MCP_TOOLS.map((tool) => tool.name),
    env: {},
    warn: () => {}
  })
  t.after(() => registry.dispose())
  const core = async (name) => `core ${name}`
  const mcp = (projectId) => ({ serverVersion: 'test', ...mcpContext(projectId, core, registry, MCP_TOOLS) })
  const rpc = async (projectId, method, params) => (await handleMcpBody(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), mcp(projectId))).json.result
  const names = async (projectId) => (await rpc(projectId, 'tools/list', {})).tools.map((tool) => tool.name)
  const learnTools = ['search_knowledge', 'get_knowledge', 'save_knowledge', 'finish_learning', 'list_suggestions', 'suggest_improvement', 'finish_suggesting']
  assert.deepEqual((await names('on')).filter((n) => learnTools.includes(n)).sort(), [...learnTools].sort())
  assert.equal((await names('off')).some((n) => learnTools.includes(n)), false)
  assert.match((await rpc('on', 'initialize', {})).instructions, /search_knowledge/)
  const searched = await rpc('on', 'tools/call', { name: 'search_knowledge', arguments: { query: 'sqlite' } })
  assert.deepEqual(searched, { content: [{ type: 'text', text: JSON.stringify([], null, 2) }], isError: false })
})

test('suggestion tools: only a suggestion session; drafts stored open, a workflow saved off at once; finish counts', async (t) => {
  const emitted = []
  const added = []
  const instance = setup(t, fakeHost(tempDir(t), { emitted, added }))
  const ctx = { projectId: 'p1', caller: '' }
  const ev = [{ sessionId: 't1', title: 'One', excerpt: 'run npm test' }]
  const qbArgs = { target: 'quick-button', title: 'Run the tests', why: 'Typed twice.', evidence: ev, draft: { list: 'worktree', label: 'Test', text: 'npm test' } }
  await assert.rejects(async () => call(instance, 'suggest_improvement', { terminalId: 'other', ...qbArgs }), (e) => e.code === 'BAD_REQUEST' && /suggestion session/.test(e.message))
  await assert.rejects(async () => call(instance, 'list_suggestions', { terminalId: 'other' }), (e) => e.code === 'BAD_REQUEST' && /suggestion session/.test(e.message))
  await assert.rejects(async () => call(instance, 'finish_suggesting', { terminalId: 'other', summary: 'x' }), (e) => e.code === 'BAD_REQUEST' && /suggestion session/.test(e.message))
  // A Learn session is not a suggestion session, and the other way round
  await instance.handlers.start({ projectId: 'p1', worktreeId: 'w1' }, ctx)
  await assert.rejects(async () => call(instance, 'suggest_improvement', { terminalId: 'learn-1', ...qbArgs }), (e) => /suggestion session/.test(e.message))
  await call(instance, 'finish_learning', { terminalId: 'learn-1', summary: 'none' })
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, ctx)
  assert.equal(s.started, true)
  await assert.rejects(async () => call(instance, 'save_knowledge', { terminalId: s.terminalId, kind: 'decision', title: 'T', body: 'B' }), (e) => /Learn session/.test(e.message))
  const qb = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, ...qbArgs })
  assert.deepEqual([qb.status, typeof qb.id], ['open', 'string'])
  assert.deepEqual(emitted.at(-1), ['p1', 'changed', { projectId: 'p1' }])
  const wf = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'workflow', title: 'Review then fix', why: 'Done 3 times.', evidence: ev, draft: { name: 'Review then fix', nodes: [{ id: 'a', kind: 'trigger.manual', config: {} }], edges: [] } })
  assert.deepEqual([wf.status, wf.workflowId, wf.problems], ['accepted', 'wf1', []])
  assert.deepEqual(added.map((a) => a[0]), ['workflow'], 'only the workflow is applied at once')
  await assert.rejects(async () => call(instance, 'suggest_improvement', { terminalId: s.terminalId, ...qbArgs, draft: { list: 'x' } }), (e) => e.code === 'BAD_REQUEST')
  const listed = await call(instance, 'list_suggestions', { terminalId: s.terminalId })
  assert.deepEqual(listed.map((x) => [x.target, x.status]).sort(), [['quick-button', 'open'], ['workflow', 'accepted']])
  assert.deepEqual(await call(instance, 'finish_suggesting', { terminalId: s.terminalId, summary: 'Two.' }), { 'quick-button': 1, workflow: 1, sessions: 1 })
  assert.deepEqual(emitted.find((e) => e[1] === 'finished' && e[2].mode === 'suggest')?.[2].counts, { 'quick-button': 1, workflow: 1 })
  const again = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, ctx)
  assert.deepEqual(again, { started: false, reason: 'nothing-new', skipped: [] })
})

test('suggest_improvement: at most 8 per pass', async (t) => {
  const instance = setup(t, fakeHost(tempDir(t)))
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const add = (i) => call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'task', title: `T${i}`, why: 'w', draft: { title: `T${i}` } })
  for (let i = 0; i < 8; i++) await add(i)
  await assert.rejects(async () => add(8), (e) => e.code === 'BAD_REQUEST' && /At most 8/.test(e.message))
})

test('handlers: list, edit, accept (applies through the host), dismiss, restore; refusals', async (t) => {
  const added = []
  const emitted = []
  const host = fakeHost(tempDir(t), { added, emitted })
  const instance = setup(t, host)
  const ctx = { projectId: 'p1', caller: '' }
  const h = (name, p) => instance.handlers[name]({ projectId: 'p1', ...p }, ctx)
  const s = await h('suggest', { worktreeId: 'w1' })
  const make = (target, draft) => call(instance, 'suggest_improvement', { terminalId: s.terminalId, target, title: target, why: 'w', draft })
  const qb = await make('quick-button', { list: 'worktree', label: 'Test', text: 'npm test' })
  const au = await make('automation', { name: 'PR check', prompt: 'Check', cron: '0 9 * * *' })
  const st = await make('session-type', { name: 'Reviewer', systemPrompt: 'You review.' })
  const tk = await make('task', { title: 'Docs' })
  assert.deepEqual((await h('status', {})).running, [{ worktreeId: 'w1', terminalId: s.terminalId, mode: 'suggest' }])
  assert.equal((await h('suggestions', { status: 'open' })).suggestions.length, 4)
  assert.deepEqual((await h('suggestions', { target: 'task' })).suggestions.map((x) => x.id), [tk.id])
  await assert.rejects(async () => h('suggestions', { status: 'nope' }), (e) => e.code === 'BAD_REQUEST')

  const edited = await h('updateSuggestion', { id: qb.id, draft: { list: 'global', label: 'Tests', text: 'npm test' } })
  assert.deepEqual(edited.draft, { list: 'global', label: 'Tests', text: 'npm test' })
  await assert.rejects(async () => h('updateSuggestion', { id: qb.id, draft: { list: 'global', label: '', text: 'x' } }), (e) => e.code === 'BAD_REQUEST')

  for (const x of [qb, au, st]) await h('accept', { id: x.id })
  assert.deepEqual(added.map(([target, projectId, p]) => [target, projectId, p]), [
    ['quick-button', 'p1', { list: 'global', label: 'Tests', text: 'npm test' }],
    ['automation', 'p1', { name: 'PR check', prompt: 'Check', cron: '0 9 * * *' }],
    ['session-type', 'p1', { name: 'Reviewer', systemPrompt: 'You review.' }]
  ])
  const accepted = (await h('suggestions', { status: 'accepted' })).suggestions
  assert.deepEqual(accepted.map((x) => x.applied.id).sort(), ['au1', 'qb1', 'st1'])
  await assert.rejects(async () => h('accept', { id: qb.id }), (e) => e.code === 'CONFLICT')
  await assert.rejects(async () => h('updateSuggestion', { id: qb.id, draft: { list: 'global', label: 'x', text: 'x' } }), (e) => e.code === 'CONFLICT')

  await h('dismiss', { id: tk.id })
  await assert.rejects(async () => h('accept', { id: tk.id }), (e) => e.code === 'CONFLICT')
  await h('restore', { id: tk.id })
  await assert.rejects(async () => h('restore', { id: tk.id }), (e) => e.code === 'CONFLICT')
  await h('accept', { id: tk.id })
  assert.deepEqual(added.at(-1), ['task', 'p1', { title: 'Docs', details: '' }])
  await assert.rejects(async () => h('accept', { id: 'nope' }), (e) => e.code === 'NOT_FOUND')
  assert.ok(emitted.filter((e) => e[1] === 'changed').length >= 8)
})

test('accept: a host refusal leaves the suggestion open with its message; two accepts at once: one wins', async (t) => {
  let release
  const host = fakeHost(tempDir(t))
  host.addTask = async () => { throw Object.assign(new Error("Tasks is turned off in this project's settings"), { code: 'TOOL_ERROR' }) }
  host.addQuickButton = () => new Promise((r) => { release = () => r({ id: 'qb1' }) })
  const instance = setup(t, host)
  const ctx = { projectId: 'p1', caller: '' }
  const h = (name, p) => instance.handlers[name]({ projectId: 'p1', ...p }, ctx)
  const s = await h('suggest', { worktreeId: 'w1' })
  const tk = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'task', title: 't', why: 'w', draft: { title: 'Docs' } })
  await assert.rejects(async () => h('accept', { id: tk.id }), (e) => /turned off/.test(e.message))
  assert.equal((await h('suggestions', {})).suggestions.find((x) => x.id === tk.id).status, 'open')
  const qb = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'quick-button', title: 'q', why: 'w', draft: { list: 'worktree', label: 'T', text: 't' } })
  const first = h('accept', { id: qb.id })
  await assert.rejects(async () => h('accept', { id: qb.id }), (e) => e.code === 'CONFLICT')
  release()
  assert.equal((await first).status, 'accepted')
})

test('handlers refuse when the plugin is off', async (t) => {
  const instance = setup(t, fakeHost(tempDir(t), { enabled: false }))
  await assert.rejects(async () => instance.handlers.suggestions({ projectId: 'p1' }, { projectId: 'p1', caller: '' }), (e) => /off/.test(e.message))
  await assert.rejects(async () => instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' }), (e) => /off/.test(e.message))
})

test('suggest_improvement: parallel workflow suggestions still stop at 8 (an in-flight call holds its slot)', async (t) => {
  const added = []
  const host = fakeHost(tempDir(t), { added })
  const addWorkflow = host.addWorkflow
  host.addWorkflow = async (...a) => { await new Promise((r) => setTimeout(r, 5)); return addWorkflow(...a) }
  const instance = setup(t, host)
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const wf = (i) => call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'workflow', title: `W${i}`, why: 'w', draft: { name: `W${i}`, nodes: [], edges: [] } })
  const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => wf(i)))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 8)
  const [rejected] = results.filter((r) => r.status === 'rejected')
  assert.ok(rejected.reason.code === 'BAD_REQUEST' && /At most 8/.test(rejected.reason.message))
  assert.equal(added.length, 8)
  // A failed addWorkflow gives its slot back
  const s2host = fakeHost(tempDir(t))
  let fail = true
  const ok = s2host.addWorkflow
  s2host.addWorkflow = async (...a) => { if (fail) throw Object.assign(new Error('bad graph'), { code: 'BAD_REQUEST' }); return ok(...a) }
  const two = setup(t, s2host)
  const s2 = await two.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const wf2 = (i) => call(two, 'suggest_improvement', { terminalId: s2.terminalId, target: 'workflow', title: `W${i}`, why: 'w', draft: { name: `W${i}`, nodes: [], edges: [] } })
  for (let i = 0; i < 9; i++) await assert.rejects(async () => wf2(i), /bad graph/)
  fail = false
  for (let i = 0; i < 8; i++) await wf2(i)
})

test("suggest_improvement: evidence must cite the pass's own sessions", async (t) => {
  const instance = setup(t, fakeHost(tempDir(t)))
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const args = (sessionId) => ({ terminalId: s.terminalId, target: 'task', title: 'T', why: 'w', evidence: [{ sessionId, title: 'One', excerpt: 'x' }], draft: { title: 'T' } })
  await assert.rejects(async () => call(instance, 'suggest_improvement', args('made-up')), (e) => e.code === 'BAD_REQUEST' && /"made-up"/.test(e.message) && /t1/.test(e.message))
  assert.equal((await call(instance, 'suggest_improvement', args('t1'))).status, 'open')
})

test('list_suggestions: newest first, at most 100, why only on open ones', async (t) => {
  const dir = tempDir(t)
  const at = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
  const status = (i) => ['open', 'accepted', 'dismissed'][i % 3]
  const suggestions = Array.from({ length: 105 }, (_, i) => ({
    id: `s${i}`, target: 'task', title: `T${i}`, why: `why ${i}`, evidence: [], draft: { title: `T${i}`, details: '' }, status: status(i),
    source: { worktreeId: 'w1', branch: 'feat/x', at: at(i) }, createdAt: at(i), updatedAt: at(i)
  }))
  writeFileSync(join(dir, 'suggestions.json'), JSON.stringify({ version: 1, projects: { p1: { suggestions, suggestedFrom: [] } } }))
  const instance = setup(t, fakeHost(dir))
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const listed = await call(instance, 'list_suggestions', { terminalId: s.terminalId })
  assert.equal(listed.length, 100)
  assert.deepEqual(listed.slice(0, 3), [
    { id: 's104', target: 'task', title: 'T104', status: 'dismissed' },
    { id: 's103', target: 'task', title: 'T103', status: 'accepted' },
    { id: 's102', target: 'task', title: 'T102', status: 'open', why: 'why 102' }
  ])
  assert.equal(listed.at(-1).id, 's5')
})

test('accept: the host added it but the record write fails: TOOL_ERROR saying so, logged', async (t) => {
  const dir = tempDir(t)
  const warned = []
  const host = fakeHost(dir)
  host.log = { info() {}, warn: (m) => warned.push(m) }
  // the suggestions file becomes a folder, so the store's write after the add fails
  host.addTask = async () => { rmSync(join(dir, 'suggestions.json'), { force: true }); mkdirSync(join(dir, 'suggestions.json')); return { id: 'tk1' } }
  const instance = setup(t, host)
  const h = (name, p) => instance.handlers[name]({ projectId: 'p1', ...p }, { projectId: 'p1', caller: '' })
  const s = await h('suggest', { worktreeId: 'w1' })
  const tk = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'task', title: 't', why: 'w', draft: { title: 'Docs' } })
  await assert.rejects(async () => h('accept', { id: tk.id }), (e) => e.code === 'TOOL_ERROR' && /The task was added, but the suggestion's record couldn't be saved/.test(e.message) && /don't accept it again/.test(e.message))
  assert.equal(warned.length, 1)
  assert.match(warned[0], /tk1.*could not be saved/)
})

test('suggest_improvement: the workflow is saved but its suggestion record fails: returns the workflow id with a note, logged', async (t) => {
  const dir = tempDir(t)
  const warned = []
  const emitted = []
  const host = fakeHost(dir, { emitted })
  host.log = { info() {}, warn: (m) => warned.push(m) }
  const addWorkflow = host.addWorkflow
  // the suggestions file becomes a folder, so the store's write after the add fails
  host.addWorkflow = async (...a) => { rmSync(join(dir, 'suggestions.json'), { force: true }); mkdirSync(join(dir, 'suggestions.json')); return addWorkflow(...a) }
  const instance = setup(t, host)
  const s = await instance.handlers.suggest({ projectId: 'p1', worktreeId: 'w1' }, { projectId: 'p1', caller: '' })
  const res = await call(instance, 'suggest_improvement', { terminalId: s.terminalId, target: 'workflow', title: 'W', why: 'w', draft: { name: 'W', nodes: [], edges: [] } })
  assert.deepEqual(res, { workflowId: 'wf1', note: 'saved (off), but its suggestion could not be recorded' })
  assert.equal(warned.length, 1)
  assert.match(warned[0], /wf1.*could not be recorded/)
  assert.deepEqual(emitted.at(-1), ['p1', 'changed', { projectId: 'p1' }])
})
