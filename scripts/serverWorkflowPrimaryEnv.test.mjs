// scripts/serverWorkflowPrimaryEnv.test.mjs — Workflows W6b: the real WorkflowEnv's primaryFree / promote / demote on the
// promote fixture's temp repository (the same code as worktree.promote / worktree.demote).
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HistoryStore } from '../server/src/history/store.ts'
import { createWorkflowEnv } from '../server/src/workflows/env.ts'
import { CLAUDE_ID, MAIN_ID, branchOf, git, setup, status } from './promoteFixture.mjs'

const REASON = 'workflow Ship run run1'
const envOf = (t, s) => {
  const env = createWorkflowEnv(s.ctx)
  t.after(() => env.stopAll())
  return env
}

test('primaryFree: on the default branch and clean; not with changes, not on another branch, not for an unknown repository', async (t) => {
  const s = await setup(t)
  const env = envOf(t, s)
  assert.equal(await env.primaryFree(s.projectId, s.repoId), true)
  writeFileSync(join(s.app, 'scratch.txt'), 'x\n')
  assert.equal(await env.primaryFree(s.projectId, s.repoId), false)
  rmSync(join(s.app, 'scratch.txt'))
  git(s.app, 'switch', '-q', '-c', 'other')
  assert.equal(await env.primaryFree(s.projectId, s.repoId), false)
  assert.equal(await env.primaryFree(s.projectId, 'nope'), false)
})

test('primaryBlock: null when free; why not otherwise (changes with their count, another branch, a detached HEAD, a busy look)', async (t) => {
  const s = await setup(t)
  const env = envOf(t, s)
  assert.equal(await env.primaryBlock(s.projectId, s.repoId), null)
  writeFileSync(join(s.app, 'scratch.txt'), 'x\n')
  writeFileSync(join(s.app, 'scratch2.txt'), 'x\n')
  assert.deepEqual(await env.primaryBlock(s.projectId, s.repoId), { reason: 'changes', count: 2 })
  rmSync(join(s.app, 'scratch.txt'))
  assert.deepEqual(await env.primaryBlock(s.projectId, s.repoId), { reason: 'changes', count: 1 })
  rmSync(join(s.app, 'scratch2.txt'))
  const want = branchOf(s.app)
  git(s.app, 'switch', '-q', '-c', 'other')
  assert.deepEqual(await env.primaryBlock(s.projectId, s.repoId), { reason: 'branch', branch: 'other', want })
  git(s.app, 'switch', '-q', '--detach')
  assert.deepEqual(await env.primaryBlock(s.projectId, s.repoId), { reason: 'branch', branch: null, want })
  assert.deepEqual(await env.primaryBlock(s.projectId, 'nope'), { reason: 'busy' })
})

test("primaryBlock on a worker: the worker's answer's reason; free; a worker too old to say why, or not reached: busy", async () => {
  const answers = []
  const env = createWorkflowEnv({}, { route: (method, params) => (answers.push([method, params]), answers.next) })
  answers.next = Promise.resolve({ ok: true, result: { free: false, blocked: { reason: 'changes', count: 4 } } })
  assert.deepEqual(await env.primaryBlock('p1', 'r1', 'w1'), { reason: 'changes', count: 4 })
  assert.deepEqual(answers[0], ['worktree.primaryFree', { projectId: 'p1', repoId: 'r1', server: 'w1' }])
  answers.next = Promise.resolve({ ok: true, result: { free: true } })
  assert.equal(await env.primaryBlock('p1', 'r1', 'w1'), null)
  answers.next = Promise.resolve({ ok: true, result: { free: false } })
  assert.deepEqual(await env.primaryBlock('p1', 'r1', 'w1'), { reason: 'busy' })
  answers.next = Promise.resolve({ ok: true, result: { free: false, blocked: { reason: 'changes', count: 'lots' } } })
  assert.deepEqual(await env.primaryBlock('p1', 'r1', 'w1'), { reason: 'busy' })
  answers.next = Promise.reject(new Error('gone'))
  assert.deepEqual(await env.primaryBlock('p1', 'r1', 'w1'), { reason: 'busy' })
  answers.next = undefined
  assert.deepEqual(await env.primaryBlock('p1', 'r1', 'w1'), { reason: 'busy' })
  env.stopAll()
})

test('promote and demote: the branch into the main checkout and back, as Trek with the reason', async (t) => {
  const s = await setup(t)
  s.ctx.history = new HistoryStore(join(s.dir, 'history'))
  const env = envOf(t, s)
  const p = await env.promote(s.projectId, s.worktreeId, REASON)
  assert.deepEqual([p.mainWorktreeId, p.branch], [s.mainId, 'feat'])
  assert.ok(Array.isArray(p.moved) && Array.isArray(p.notes))
  assert.ok(p.ignoredCount >= 1, 'the fixture has an ignored folder')
  assert.equal(branchOf(s.app), 'feat')
  assert.equal(await env.primaryFree(s.projectId, s.repoId), false)
  const event = (kind) => s.ctx.history.list(s.projectId, s.repoId, 'feat').events.find((e) => e.kind === kind)
  assert.deepEqual([event('promoted').actor.kind, event('promoted').reason], ['trek', REASON])
  const d = await env.demote(s.projectId, s.repoId, 'feat', REASON)
  assert.equal(d.path, s.path)
  assert.equal(branchOf(s.app), 'main')
  assert.equal(branchOf(s.path), 'feat')
  assert.deepEqual(status(s.app), [])
  assert.ok(s.repo().worktrees.some((w) => w.id === d.worktreeId && !w.isMain))
  assert.deepEqual([event('demoted').actor.kind, event('demoted').reason], ['trek', REASON])
  assert.equal(await env.primaryFree(s.projectId, s.repoId), true)
})

test('promote refuses hidden changes and an aborted signal; demote refuses a main checkout on another branch (primaryMoved)', async (t) => {
  const s = await setup(t)
  const env = envOf(t, s)
  git(s.path, 'update-index', '--skip-worktree', 'feat.txt')
  await assert.rejects(env.promote(s.projectId, s.worktreeId, REASON), { message: '1 file flagged skip-worktree or assume-unchanged has changes a promote would lose: feat.txt' })
  git(s.path, 'update-index', '--no-skip-worktree', 'feat.txt')
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(env.promote(s.projectId, s.worktreeId, REASON, stopped.signal))
  assert.equal(branchOf(s.app), 'main')
  await assert.rejects(env.demote(s.projectId, s.repoId, 'feat', REASON), (err) => err.details?.reason === 'primaryMoved' && err.message === "the main checkout isn't on feat any more")
})

test("demote with the run: only the sessions its Promote moved and the ones it started follow; the user's stay in the main checkout", async (t) => {
  const s = await setup(t)
  const env = envOf(t, s)
  const p = await env.promote(s.projectId, s.worktreeId, REASON)
  assert.deepEqual(p.moved, [CLAUDE_ID])
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.push(
      { id: 'wf-mine', title: 'Mine', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'workflow', workflowId: 'w1', runId: 'run1', nodeId: 'n1' } },
      { id: 'wf-other', title: 'Other', llm: { provider: 'claude' }, queue: [], status: 'idle', context: { kind: 'workflow', workflowId: 'w1', runId: 'run2', nodeId: 'n1' } }
    )
  })
  const d = await env.demote(s.projectId, s.repoId, 'feat', REASON, undefined, { runId: 'run1', moved: p.moved })
  assert.deepEqual([...d.moved].sort(), [CLAUDE_ID, 'wf-mine'].sort())
  const rows = s.repo().worktrees
  assert.deepEqual(rows.find((w) => w.isMain).sessions.map((x) => x.id), [MAIN_ID, 'wf-other'])
  assert.deepEqual(rows.find((w) => w.id === d.worktreeId).sessions.map((x) => x.id).sort(), [CLAUDE_ID, 'wf-mine'].sort())
})
