import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capDigest, DIGEST_MAX } from '../plugins/learn/server/digests.ts'
import { learningPrompt } from '../plugins/learn/server/prompt.ts'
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
})

function setup(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'learn-passes-'))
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
  const passes = createPasses({ host, store, digestDir: join(dir, 'digests'), newId: () => 'pass1' })
  return { dir, store, passes, started, fire: (e) => activity(e) }
}

test('start: digests the unlearned sessions, skips missing transcripts, starts the Learn session', async () => {
  const { dir, passes, started } = setup()
  const r = await passes.start('p1', 'w1')
  assert.deepEqual(r, { started: true, terminalId: 'learn-1', sessions: 2, skipped: [{ title: 'Three', reason: 'no transcript found' }] })
  const files = readdirSync(join(dir, 'digests', 'p1', 'pass1')).sort()
  assert.deepEqual(files, ['t1.md', 't2.md'])
  assert.equal(readFileSync(join(dir, 'digests', 'p1', 'pass1', 't1.md'), 'utf8'), '# Session: One\n\nDIGEST(raw-t1)')
  assert.equal(started[0].title, 'Learn: feat/x')
  assert.deepEqual(passes.running('p1'), [{ worktreeId: 'w1', terminalId: 'learn-1' }])
  await assert.rejects(passes.start('p1', 'w1'), (e) => e.code === 'CONFLICT')
})

test('finish: marks the sessions learned, drops digests, counts saves; a second start finds nothing new', async () => {
  const { dir, store, passes } = setup()
  await passes.start('p1', 'w1')
  const pass = passes.byTerminal('p1', 'learn-1')
  assert.deepEqual(pass.sources.map((s) => s.sessionId), ['t1', 't2'])
  passes.counted('p1', 'learn-1', 'decision')
  passes.counted('p1', 'learn-1', 'convention')
  assert.deepEqual(passes.finish('p1', 'learn-1', 'did it'), { decisions: 1, conventions: 1, sessions: 2 })
  assert.deepEqual([store.isLearned('p1', 't1'), store.isLearned('p1', 't2'), store.isLearned('p1', 't3')], [true, true, false])
  assert.equal(existsSync(join(dir, 'digests', 'p1', 'pass1')), false)
  assert.deepEqual(passes.running('p1'), [])
  const again = await passes.start('p1', 'w1')
  assert.deepEqual(again, { started: false, reason: 'no-transcripts', skipped: [{ title: 'Three', reason: 'no transcript found' }] })
})

test('the Learn session ending without finish drops the pass; sessions stay unlearned', async () => {
  const { store, passes, fire } = setup()
  await passes.start('p1', 'w1')
  fire({ kind: 'session.status', projectId: 'p1', terminalId: 'learn-1', to: 'exited' })
  assert.deepEqual(passes.running('p1'), [])
  assert.equal(store.isLearned('p1', 't1'), false)
})

test('nothing new when every session is learned; a start failure drops the pass', async () => {
  const a = setup()
  a.store.markLearned('p1', ['t1', 't2', 't3'])
  assert.deepEqual(await a.passes.start('p1', 'w1'), { started: false, reason: 'nothing-new', skipped: [] })
  const b = setup({ startGlobalSession: () => { throw Object.assign(new Error('boom'), { code: 'NOT_CONFIGURED' }) } })
  await assert.rejects(b.passes.start('p1', 'w1'), /boom/)
  assert.deepEqual(b.passes.running('p1'), [])
  assert.equal(existsSync(join(b.dir, 'digests', 'p1', 'pass1')), false)
})
