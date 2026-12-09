// scripts/serverPromoteInProcess.test.mjs — W6b: the promote and demote as in-process calls (promoteToPrimary, demoteFromPrimary),
// mainCheckoutFree, and the hidden-changes refusal, on the promote fixture's temp repository.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HistoryStore } from '../server/src/history/store.ts'
import { demoteFromPrimary, hiddenChangesMessage, mainCheckoutFree, promoteChanging, promoteToPrimary } from '../server/src/promote/promoteHandlers.ts'
import { realPath } from '../src/host/pathContainment.ts'
import { CLAUDE_ID, MAIN_ID, branchOf, git, setup, status } from './promoteFixture.mjs'

const TREK = { actor: { kind: 'trek' }, reason: 'workflow Ship run run1' }

test('hiddenChangesMessage: one file, many files, the first five named', () => {
  assert.equal(hiddenChangesMessage({ hiddenChanges: ['a'], hiddenChangesCount: 1 }), '1 file flagged skip-worktree or assume-unchanged has changes a promote would lose: a')
  assert.equal(hiddenChangesMessage({ hiddenChanges: ['a', 'b'], hiddenChangesCount: 2 }), '2 files flagged skip-worktree or assume-unchanged have changes a promote would lose: a, b')
  assert.equal(
    hiddenChangesMessage({ hiddenChanges: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], hiddenChangesCount: 9 }),
    '9 files flagged skip-worktree or assume-unchanged have changes a promote would lose: a, b, c, d, e, and 4 more'
  )
  assert.equal(hiddenChangesMessage({ hiddenChanges: [], hiddenChangesCount: 3 }), '3 files flagged skip-worktree or assume-unchanged have changes a promote would lose')
})

test('promoteToPrimary (default teardown, strict) promotes as worktree.promote does, recorded as given', async (t) => {
  const s = await setup(t)
  s.ctx.history = new HistoryStore(join(s.dir, 'history'))
  const r = await promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true, attribution: TREK })
  assert.equal(r.result.worktreeId, s.mainId)
  assert.equal(r.branch, 'feat')
  assert.equal(r.repoId, s.repoId)
  assert.ok(r.plan.ignoredCount >= 1, 'the fixture has an ignored folder')
  assert.equal(branchOf(s.app), 'feat')
  const promoted = s.ctx.history.list(s.projectId, s.repoId, 'feat').events.find((e) => e.kind === 'promoted')
  assert.deepEqual([promoted.actor.kind, promoted.reason], ['trek', TREK.reason])
})

test('strict: refuses hidden changes, and a main checkout off its default branch; nothing changes', async (t) => {
  const s = await setup(t)
  git(s.path, 'update-index', '--skip-worktree', 'feat.txt')
  await assert.rejects(
    promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true }),
    (err) => err.code === 'CONFLICT' && err.message === '1 file flagged skip-worktree or assume-unchanged has changes a promote would lose: feat.txt'
  )
  assert.equal(branchOf(s.app), 'main')
  git(s.path, 'update-index', '--no-skip-worktree', 'feat.txt')
  git(s.app, 'switch', '-q', '-c', 'other')
  await assert.rejects(
    promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true }),
    (err) => err.code === 'CONFLICT' && /isn't on main$/.test(err.message)
  )
  assert.equal(branchOf(s.app), 'other')
})

test('demoteFromPrimary: back into a worktree at the default path; refuses (primaryMoved) a main checkout on another branch', async (t) => {
  const s = await setup(t)
  s.ctx.history = new HistoryStore(join(s.dir, 'history'))
  await assert.rejects(
    demoteFromPrimary(s.ctx, { projectId: s.projectId, repoId: s.repoId }, { expectBranch: 'feat' }),
    (err) => err.code === 'CONFLICT' && err.details?.reason === 'primaryMoved' && err.message === "the main checkout isn't on feat any more"
  )
  await promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true })
  const d = await demoteFromPrimary(s.ctx, { projectId: s.projectId, repoId: s.repoId }, { expectBranch: 'feat', attribution: TREK })
  assert.equal(d.path, s.path)
  assert.equal(d.branch, 'feat')
  assert.equal(branchOf(s.app), 'main')
  assert.equal(branchOf(s.path), 'feat')
  assert.deepEqual(status(s.app), [])
  assert.ok(s.repo().worktrees.some((w) => w.id === d.result.worktreeId && !w.isMain))
  const demoted = s.ctx.history.list(s.projectId, s.repoId, 'feat').events.find((e) => e.kind === 'demoted')
  assert.deepEqual([demoted.actor.kind, demoted.reason], ['trek', TREK.reason])
})

test("demoteFromPrimary's carry: only the sessions it picks follow the branch; the others stay in the main checkout", async (t) => {
  const s = await setup(t)
  const p = await promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true })
  assert.deepEqual(p.result.moved, [CLAUDE_ID])
  // A session the run started in the main checkout, and one another run started there
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.push(
      { id: 'wf-mine', title: 'Mine', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'n1' } },
      { id: 'wf-other', title: 'Other', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'workflow', workflowId: 'w1', runId: 'run2', nodeId: 'n1' } }
    )
  })
  const carry = (x) => p.result.moved.includes(x.id) || (x.context?.kind === 'workflow' && x.context.runId === 'run1')
  const d = await demoteFromPrimary(s.ctx, { projectId: s.projectId, repoId: s.repoId }, { expectBranch: 'feat', carry })
  assert.deepEqual([...d.result.moved].sort(), [CLAUDE_ID, 'wf-mine'].sort())
  assert.equal(branchOf(s.app), 'main')
  const rows = s.repo().worktrees
  assert.deepEqual(rows.find((w) => w.isMain).sessions.map((x) => x.id), [MAIN_ID, 'wf-other'])
  assert.deepEqual(rows.find((w) => w.id === d.result.worktreeId).sessions.map((x) => x.id).sort(), [CLAUDE_ID, 'wf-mine'].sort())
})

test("demoteFromPrimary's carry only narrows: a carried session started on the default branch stays in the main checkout", async (t) => {
  const s = await setup(t)
  const p = await promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true })
  assert.deepEqual(p.result.moved, [CLAUDE_ID])
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.push(
      { id: 'on-main', title: 'On main', llm: { provider: 'claude' }, queue: [], status: 'idle', branch: 'main', context: { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'n1' } }
    )
  })
  // A carry that picks every session, the default branch's too
  const d = await demoteFromPrimary(s.ctx, { projectId: s.projectId, repoId: s.repoId }, { expectBranch: 'feat', carry: () => true })
  assert.deepEqual(d.result.moved, [CLAUDE_ID])
  const rows = s.repo().worktrees
  assert.deepEqual(rows.find((w) => w.isMain).sessions.map((x) => x.id), [MAIN_ID, 'on-main'])
  assert.deepEqual(rows.find((w) => w.id === d.result.worktreeId).sessions.map((x) => x.id), [CLAUDE_ID])
})

test('demoteFromPrimary without carry: every session of the branch that can follow does (as worktree.demote); the main checkout\'s own stays', async (t) => {
  const s = await setup(t)
  await promoteToPrimary(s.ctx, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true })
  // One started in the main checkout while on feat belongs to feat too.
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.push({ id: 'on-feat', agentSessionId: '44444444-2222-4333-8444-555555555555', title: 'On feat', llm: { provider: 'claude' }, queue: [], status: 'idle', branch: 'feat' })
  })
  const d = await demoteFromPrimary(s.ctx, { projectId: s.projectId, repoId: s.repoId }, { expectBranch: 'feat' })
  assert.deepEqual([...d.result.moved].sort(), [CLAUDE_ID, 'on-feat'].sort())
  assert.deepEqual(s.repo().worktrees.find((w) => w.isMain).sessions.map((x) => x.id), [MAIN_ID])
})

test('mainCheckoutFree: on the default branch and clean, nothing changing or blocking it', async (t) => {
  const s = await setup(t)
  const free = () => mainCheckoutFree(s.ctx, s.projectId, s.repoId)
  assert.equal(await free(), true)
  writeFileSync(join(s.app, 'scratch.txt'), 'x\n')
  assert.equal(await free(), false, 'untracked changes')
  rmSync(join(s.app, 'scratch.txt'))
  const unblock = s.ctx.sessions.blockPath(s.app)
  assert.equal(await free(), false, 'blocked by another operation')
  unblock()
  promoteChanging.add(realPath(s.app))
  try {
    assert.equal(await free(), false, 'a promote is changing it')
  } finally {
    promoteChanging.delete(realPath(s.app))
  }
  git(s.app, 'switch', '-q', '-c', 'other')
  assert.equal(await free(), false, 'on another branch')
  assert.equal(await mainCheckoutFree(s.ctx, s.projectId, 'no-such-repo'), false, 'never throws')
  assert.equal(await mainCheckoutFree(s.ctx, 'no-such-project', s.repoId), false, 'never throws')
})

/** A made-up teardown participant ('probe') whose plan is `plan`; `torn` collects what its teardown was asked to do */
function probe(plan) {
  const torn = []
  const lifecycle = { plan: async () => plan(), teardown: async (_ctx, _wt, _op, ids) => void torn.push(...ids) }
  return { torn, plugins: { lifecycles: () => [{ id: 'probe', lifecycle }] } }
}

test("default teardown: a running item not ticked by default refuses the promote before anything is torn down", async (t) => {
  const s = await setup(t)
  const one = probe(() => [
    { id: 'vm', label: 'Delete the VM “feat”', checked: false, running: true },
    { id: 'cache', label: 'Clear the cache', checked: true, running: true }
  ])
  await assert.rejects(
    promoteToPrimary({ ...s.ctx, plugins: one.plugins }, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true }),
    (err) => err.code === 'CONFLICT' && err.message === 'Delete the VM “feat” is running and a promote would leave it behind; stop it first'
  )
  assert.deepEqual(one.torn, [])
  assert.equal(branchOf(s.app), 'main')
  const many = probe(() => ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id.toUpperCase(), checked: false, running: true })))
  await assert.rejects(
    promoteToPrimary({ ...s.ctx, plugins: many.plugins }, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true }),
    (err) => err.code === 'CONFLICT' && err.message === 'A, B, C and 2 more are running and a promote would leave them behind; stop them first'
  )
  assert.deepEqual(many.torn, [])
  // Running but ticked by default, or not running: the promote goes ahead and tears down the ticked ones.
  const fine = probe(() => [
    { id: 'cache', label: 'Clear the cache', checked: true, running: true },
    { id: 'logs', label: 'Delete the logs', checked: false }
  ])
  await promoteToPrimary({ ...s.ctx, plugins: fine.plugins }, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true })
  assert.deepEqual(fine.torn, ['cache'])
  assert.equal(branchOf(s.app), 'feat')
})

test("default teardown: a participant whose plan fails refuses the promote; nothing was changed", async (t) => {
  const s = await setup(t)
  const broken = probe(() => {
    throw new Error('the VM service is down')
  })
  t.mock.method(console, 'warn', () => {})
  await assert.rejects(
    promoteToPrimary({ ...s.ctx, plugins: broken.plugins }, { projectId: s.projectId, worktreeId: s.worktreeId }, { teardown: 'default', strict: true }),
    (err) => err.code === 'CONFLICT' && err.message === "couldn't check probe before promoting; nothing was changed"
  )
  assert.deepEqual(broken.torn, [])
  assert.equal(branchOf(s.app), 'main')
  assert.deepEqual(status(s.app), [])
})
