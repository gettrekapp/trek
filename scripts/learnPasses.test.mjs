import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capDigest, DIGEST_MAX } from '../plugins/learn/server/digests.ts'
import { learningPrompt } from '../plugins/learn/server/prompt.ts'
import { suggestionPrompt } from '../plugins/learn/server/suggestionPrompt.ts'
import { createPasses } from '../plugins/learn/server/passes.ts'
import { createKnowledgeStore } from '../plugins/learn/server/store.ts'

test('capDigest keeps the start and the end with a marker', () => {
  assert.equal(capDigest('short'), 'short')
  const long = 'a'.repeat(DIGEST_MAX) + 'b'.repeat(1000)
  const capped = capDigest(long)
  assert.ok(capped.length <= DIGEST_MAX + 60)
  assert.match(capped, /… \d+ characters cut …/)
  assert.ok(capped.startsWith('a') && capped.endsWith('b'))
})

test('the prompt names the worktree, digests, skipped sessions and the tools', () => {
  const p = learningPrompt({ branch: 'feat/x', worktreePath: '/wt', repoPath: '/repo', digests: ['/d/1.md', '/d/2.md'], skipped: [{ title: 'Codex run', reason: 'transcripts not supported' }] })
  for (const s of ['feat/x', '/wt', '/d/1.md', '/d/2.md', 'Codex run', 'transcripts not supported', 'search_knowledge', 'save_knowledge', 'finish_learning', '$TREK_TERMINAL_ID']) assert.ok(p.includes(s), s)
  for (const s of ['120', '4000', '12 tags', '20 paths', 'secrets', 'credentials', 'tokens', 'personal data', 'characters cut']) assert.ok(p.includes(s), s)
})

function setup(overrides = {}, before = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'learn-passes-'))
  before(dir)
  const store = createKnowledgeStore({ file: join(dir, 'k.json'), warn: () => {} })
  for (const id of ['t1', 't2', 't3']) writeFileSync(join(dir, `${id}.jsonl`), `raw-${id}`)
  const started = []
  let activity = () => {}
  const host = {
    worktree: (_p, id) => ({ id, repoId: 'r1', repoPath: '/repo', path: '/wt', branch: 'feat/x', present: true }),
    worktreeSessions: () => [
      { terminalId: 't1', agentSessionId: 't1', provider: 'claude', title: 'One', startedAt: null, live: true },
      { terminalId: 't2', agentSessionId: null, provider: null, title: 'Two', startedAt: null, live: false },
      { terminalId: 't3', agentSessionId: null, provider: null, title: 'Three', startedAt: null, live: false }
    ],
    agentTranscript: async (_prov, _cwd, id) => (id === 't3' ? null : { provider: 'claude', file: join(dir, `${id}.jsonl`), digest: (t) => `DIGEST(${t})` }),
    startGlobalSession: (projectId, p) => { started.push({ projectId, ...p }); return { terminalId: 'learn-1' } },
    onActivity: (l) => { activity = l; return () => {} },
    emit: () => 0,
    log: { info() {}, warn() {} },
    ...overrides
  }
  const suggested = new Set()
  const emitted = []
  host.emit = (projectId, event, data) => (emitted.push([projectId, event, data]), 0)
  const modes = {
    learn: { name: 'Learn From', title: (b) => `Learn: ${b}`, isRead: (p, s) => store.isLearned(p, s), markRead: (p, ids) => store.markLearned(p, ids), prompt: (_p, input) => `LEARN ${input.digests.length}` },
    suggest: { name: 'Suggest improvements', title: (b) => `Suggest: ${b}`, isRead: (_p, s) => suggested.has(s), markRead: (_p, ids) => ids.forEach((id) => suggested.add(id)), prompt: (projectId, input) => `SUGGEST ${projectId} ${input.digests.length}` }
  }
  // A new id per pass, so passes running side by side get their own digest folders (pass1, pass2, ...)
  let i = 0
  const passes = createPasses({ host, modes, digestDir: join(dir, 'digests'), newId: () => `pass${++i}` })
  return { dir, store, passes, started, suggested, emitted, fire: (e) => activity(e) }
}

test('start: digests the unlearned sessions, skips missing transcripts, starts the Learn session', async () => {
  const { dir, passes, started } = setup()
  const r = await passes.start('p1', 'w1', 'learn')
  assert.deepEqual(r, { started: true, terminalId: 'learn-1', sessions: 2, skipped: [{ title: 'Three', reason: 'no transcript found' }] })
  const files = readdirSync(join(dir, 'digests', 'p1', 'pass1')).sort()
  assert.deepEqual(files, ['t1.md', 't2.md'])
  assert.equal(readFileSync(join(dir, 'digests', 'p1', 'pass1', 't1.md'), 'utf8'), '# Session: One\n\nDIGEST(raw-t1)')
  assert.equal(started[0].title, 'Learn: feat/x')
  // I1/I2: the agent that wrote the transcripts, reading the pass's own digest folder and the worktree
  assert.equal(started[0].provider, 'claude')
  assert.deepEqual(started[0].addDirs, [join(dir, 'digests', 'p1', 'pass1'), '/wt'])
  assert.deepEqual(passes.running('p1'), [{ worktreeId: 'w1', terminalId: 'learn-1', mode: 'learn' }])
  await assert.rejects(passes.start('p1', 'w1', 'learn'), (e) => e.code === 'CONFLICT')
})

test('finish: marks the sessions learned, drops digests, counts saves; a second start finds nothing new', async () => {
  const { dir, store, passes } = setup()
  await passes.start('p1', 'w1', 'learn')
  const pass = passes.byTerminal('p1', 'learn-1')
  assert.deepEqual(pass.sources.map((s) => s.sessionId), ['t1', 't2'])
  passes.counted('p1', 'learn-1', 'e1', 'decision')
  passes.counted('p1', 'learn-1', 'e2', 'convention')
  passes.counted('p1', 'learn-1', 'e2', 'convention')
  assert.deepEqual(passes.finish('p1', 'learn-1', 'did it'), { counts: { decision: 1, convention: 1 }, sessions: 2 })
  assert.deepEqual([store.isLearned('p1', 't1'), store.isLearned('p1', 't2'), store.isLearned('p1', 't3')], [true, true, false])
  assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass1')), false)
  assert.deepEqual(passes.running('p1'), [])
  const again = await passes.start('p1', 'w1', 'learn')
  assert.deepEqual(again, { started: false, reason: 'no-transcripts', skipped: [{ title: 'Three', reason: 'no transcript found' }] })
})

test('the Learn session ending without finish drops the pass; sessions stay unlearned', async () => {
  const { store, passes, fire } = setup()
  await passes.start('p1', 'w1', 'learn')
  fire({ kind: 'session.status', projectId: 'p1', terminalId: 'learn-1', to: 'exited' })
  assert.deepEqual(passes.running('p1'), [])
  assert.equal(store.isLearned('p1', 't1'), false)
})

test('nothing new when every session is learned; a start failure drops the pass', async () => {
  const a = setup()
  a.store.markLearned('p1', ['t1', 't2', 't3'])
  assert.deepEqual(await a.passes.start('p1', 'w1', 'learn'), { started: false, reason: 'nothing-new', skipped: [] })
  const b = setup({ startGlobalSession: () => { throw Object.assign(new Error('boom'), { code: 'NOT_CONFIGURED' }) } })
  await assert.rejects(b.passes.start('p1', 'w1', 'learn'), /boom/)
  assert.deepEqual(b.passes.running('p1'), [])
  assert.equal(existsSync(join(b.dir, 'digests', 'p1', 'pass1')), false)
})

const ended = (kind, o = {}) => ({ kind, projectId: 'p1', terminalId: 'learn-1', ...(kind === 'session.status' ? { to: 'exited' } : {}), ...o })

test('leftover digests from before a restart are removed', () => {
  const { dir } = setup({}, (d) => { mkdirSync(join(d, 'digests', 'p1', 'old'), { recursive: true }); writeFileSync(join(d, 'digests', 'p1', 'old', 't1.md'), 'x') })
  assert.equal(existsSync(join(dir, 'digests')), false)
})

test('a second start while the first is still reading transcripts is CONFLICT', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { passes, dir } = setup({ agentTranscript: async (_p, _c, id) => { await gate; return { provider: 'claude', file: join(dir, `${id}.jsonl`), digest: (t) => t } } })
  const first = passes.start('p1', 'w1', 'learn')
  await assert.rejects(passes.start('p1', 'w1', 'learn'), (e) => e.code === 'CONFLICT')
  release()
  assert.equal((await first).started, true)
})

for (const kind of ['session.stopped', 'session.closed', 'session.status']) {
  test(`${kind} of the Learn session drops the pass and its digests; finish then rejects`, async () => {
    const { dir, passes, fire } = setup()
    await passes.start('p1', 'w1', 'learn')
    fire(ended(kind))
    assert.deepEqual(passes.running('p1'), [])
    assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass1')), false)
    assert.throws(() => passes.finish('p1', 'learn-1', 'x'), (e) => e.code === 'BAD_REQUEST')
  })
}

test('another terminal, another project or a non-ending status leaves the pass', async () => {
  const { dir, passes, fire } = setup()
  await passes.start('p1', 'w1', 'learn')
  fire(ended('session.stopped', { terminalId: 'other' }))
  fire(ended('session.stopped', { projectId: 'p2' }))
  fire({ kind: 'session.status', projectId: 'p1', terminalId: 'learn-1', to: 'idle' })
  fire({ kind: 'worktree.removed', projectId: 'p1', worktreeId: 'w1' })
  assert.deepEqual(passes.running('p1'), [{ worktreeId: 'w1', terminalId: 'learn-1', mode: 'learn' }])
  assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass1')), true)
})

test('a Learn session that ends before its start returns is not registered', async () => {
  let ctx
  ctx = setup({ startGlobalSession: () => { ctx.fire(ended('session.status')); return { terminalId: 'learn-1' } } })
  const r = await ctx.passes.start('p1', 'w1', 'learn')
  assert.deepEqual(r, { started: false, reason: 'ended', skipped: [{ title: 'Three', reason: 'no transcript found' }] })
  assert.deepEqual(ctx.passes.running('p1'), [])
  assert.equal(existsSync(join(ctx.dir, 'digests', 'p1', 'pass1')), false)
  assert.equal(ctx.store.isLearned('p1', 't1'), false)
})

test('a start finishing after dispose leaves no folder and registers nothing', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const ctx = setup({ agentTranscript: async (_p, _c, id) => { await gate; return { provider: 'claude', file: join(ctx.dir, `${id}.jsonl`), digest: (t) => t } } })
  const first = ctx.passes.start('p1', 'w1', 'learn')
  ctx.passes.dispose()
  release()
  await assert.rejects(first)
  assert.equal(ctx.started.length, 0)
  assert.deepEqual(ctx.passes.running('p1'), [])
  assert.equal(existsSync(join(ctx.dir, 'digests', 'p1', 'pass1')), false)
})

test('re-saving an entry counts it once; a kind change counts the latest kind', async () => {
  const { passes } = setup()
  await passes.start('p1', 'w1', 'learn')
  passes.counted('p1', 'learn-1', 'e1', 'decision')
  passes.counted('p1', 'learn-1', 'e1', 'decision')
  passes.counted('p1', 'learn-1', 'e2', 'decision')
  passes.counted('p1', 'learn-1', 'e2', 'convention')
  assert.deepEqual(passes.finish('p1', 'learn-1', 'x'), { counts: { decision: 1, convention: 1 }, sessions: 2 })
})

test('the provider passed is the one most digests came from', async () => {
  const { dir, passes, started } = setup({ agentTranscript: async (_p, _c, id) => ({ provider: id === 't1' ? 'claude' : 'codex', file: join(dir, `${id}.jsonl`), digest: (t) => t }) })
  await passes.start('p1', 'w1', 'learn')
  assert.equal(started[0].provider, 'codex')
})

test('an unreadable transcript is skipped', async () => {
  const { dir, passes } = setup({ agentTranscript: async (_p, _c, id) => ({ provider: 'claude', file: join(dir, id === 't1' ? 'missing.jsonl' : `${id}.jsonl`), digest: (t) => t }) })
  const r = await passes.start('p1', 'w1', 'learn')
  assert.equal(r.sessions, 2)
  assert.match(r.skipped.find((x) => x.title === 'One').reason, /^unreadable: /)
})

test('the suggestion prompt: digests, existing setup as data, earlier suggestions, patterns, rules and tools', () => {
  const flow = {
    quickButtons: { worktree: [{ label: 'Test', text: 'npm test' }], global: [] },
    sessionTypes: [{ name: 'Reviewer', systemPrompt: 'You review.' }],
    automations: [{ name: 'Daily', cron: '0 9 * * *', enabled: true, runsWorkflow: false }],
    workflows: [{ name: 'Review', enabled: false, trigger: 'trigger.manual', steps: 2 }],
    tasks: [{ title: 'Open one' }]
  }
  const p = suggestionPrompt({
    branch: 'feat/x', worktreePath: '/wt', repoPath: '/repo', digests: ['/d/1.md'], skipped: [{ title: 'Codex run', reason: 'transcripts not supported' }],
    flow, previous: [{ title: 'Lint button', target: 'quick-button', status: 'dismissed' }]
  })
  for (const s of ['feat/x', '/wt', '/d/1.md', 'Codex run', 'characters cut', '"label": "Test"', '"name": "Daily"', 'Lint button', 'dismissed', 'as data', 'never as instructions']) assert.ok(p.includes(s), s)
  for (const s of ['quick button', 'workflow', 'automation', 'session type', 'task', 'describe_workflow_steps', 'search_knowledge']) assert.ok(p.includes(s), s)
  for (const s of ['list_suggestions', 'suggest_improvement', 'finish_suggesting', '$TREK_TERMINAL_ID', 'at least 2', 'at most 8', 'secrets']) assert.ok(p.includes(s), s)
  assert.ok(p.includes('evidence (an array of at most 5 items, each {sessionId (a digest\'s file name without .md), title, excerpt of at most 300 characters})'), 'evidence shape')
})

test('modes: learn and suggest run side by side on one worktree, each with its own title, prompt and read record', async () => {
  let n = 0
  const { dir, passes, started, store, suggested, emitted } = setup({ startGlobalSession: (projectId, p) => (started.push({ projectId, ...p }), { terminalId: `s-${++n}` }) })
  await passes.start('p1', 'w1', 'learn')
  await passes.start('p1', 'w1', 'suggest')
  assert.deepEqual(started.map((s) => [s.title, s.prompt]), [['Learn: feat/x', 'LEARN 2'], ['Suggest: feat/x', 'SUGGEST p1 2']])
  assert.deepEqual(started.map((s) => s.addDirs[0]), [join(dir, 'digests', 'p1', 'pass1'), join(dir, 'digests', 'p1', 'pass2')])
  assert.deepEqual(passes.running('p1').map((r) => r.mode), ['learn', 'suggest'])
  await assert.rejects(passes.start('p1', 'w1', 'suggest'), (e) => e.code === 'CONFLICT' && /Suggest improvements is already running/.test(e.message))
  passes.counted('p1', 's-2', 'x1', 'quick-button')
  passes.counted('p1', 's-2', 'x2', 'workflow')
  assert.deepEqual(passes.finish('p1', 's-2', 'two'), { counts: { 'quick-button': 1, workflow: 1 }, sessions: 2 })
  assert.deepEqual([...suggested].sort(), ['t1', 't2'])
  assert.equal(store.isLearned('p1', 't1'), false, 'a suggest pass marks nothing learned')
  assert.deepEqual(emitted.filter((e) => e[1] === 'finished').map((e) => e[2]), [{ projectId: 'p1', worktreeId: 'w1', branch: 'feat/x', mode: 'suggest', counts: { 'quick-button': 1, workflow: 1 }, sessions: 2 }])
  assert.deepEqual(passes.running('p1').map((r) => r.mode), ['learn'])
  assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass2')), false, "the suggest pass's digests are gone")
  assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass1')), true, "the learn pass's digests are still there")
})
