// scripts/serverPromoteOut.test.mjs — a promote while the main checkout is on another feature branch (A): A is
// "promoted out" into its own worktree, with the main checkout's sessions that belong to it, before the
// worktree's branch comes in; and the main checkout's sessions remember the branch they belong to.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectDir } from '../src/main/claudeSessionService.ts'
import { promoteTestHooks } from '../server/src/promote/promoteHandlers.ts'
import { defaultWorktreePath } from '../server/src/worktreeHandlers.ts'
import { promotePrompt, demotePrompt } from '../src/shared/promoteText.ts'
import { CLAUDE_ID, MAIN_ID, branchOf, git, setup, status } from './promoteFixture.mjs'

const SECOND_ID = '33333333-2222-4333-8444-555555555555'

const mainRow = (s) => s.repo().worktrees.find((w) => w.isMain)

/**
 * feat promoted into the main checkout (its work committed there), the main checkout's own session marked as
 * started on main, a Codex session started on feat in the main checkout, and a second worktree `second` with a
 * Claude session and its history.
 */
async function onFeatWithSecond(t) {
  const s = await setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.find((x) => x.id === MAIN_ID).branch = 'main'
  })
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })
  assert.equal(r.ok, true, JSON.stringify(r))
  git(s.app, 'add', '-A')
  git(s.app, 'commit', '-q', '-m', 'feat work')
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.push({ id: 'codex-feat', title: 'Codex feat', llm: { provider: 'codex' }, queue: [], status: 'idle', branch: 'feat' })
  })
  const made = await s.call('worktree.create', { projectId: s.projectId, repoId: s.repoId, branch: 'second', createBranch: true })
  assert.equal(made.ok, true, JSON.stringify(made))
  const secondId = made.result.worktreeId
  const secondPath = s.repo().worktrees.find((w) => w.id === secondId).path
  mkdirSync(projectDir(secondPath), { recursive: true })
  writeFileSync(join(projectDir(secondPath), `${SECOND_ID}.jsonl`), '{"type":"user"}\n')
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.id === secondId).sessions.push(
      { id: SECOND_ID, agentSessionId: SECOND_ID, title: 'Claude second', llm: { provider: 'claude' }, queue: [], status: 'idle' }
    )
  })
  return { ...s, secondId, secondPath }
}

test('a promote hands its sessions to the main checkout marked with the branch they belong to', async (t) => {
  const s = await setup(t)
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(mainRow(s).sessions.find((x) => x.id === CLAUDE_ID).branch, 'feat')
})

test('a session started in the main checkout belongs to the branch it is on; one started in a worktree is not marked', async (t) => {
  const s = await setup(t)
  const onMain = await s.call('session.start', { projectId: s.projectId, worktreeId: s.mainId, cols: 80, rows: 24 })
  assert.equal(onMain.ok, true, JSON.stringify(onMain))
  assert.equal(mainRow(s).sessions.find((x) => x.id === onMain.result.sessionId).branch, 'main')
  const inWorktree = await s.call('session.start', { projectId: s.projectId, worktreeId: s.worktreeId, cols: 80, rows: 24 })
  assert.equal(inWorktree.ok, true, JSON.stringify(inWorktree))
  const row = s.repo().worktrees.find((w) => w.id === s.worktreeId)
  assert.equal(row.sessions.find((x) => x.id === inWorktree.result.sessionId).branch, undefined)
})

test('promote while the main checkout is on another branch: the plan says that branch moves out to a worktree with its sessions', async (t) => {
  const s = await onFeatWithSecond(t)
  const started = await s.call('session.start', { projectId: s.projectId, worktreeId: s.mainId, cols: 80, rows: 24 })
  assert.equal(started.ok, true, JSON.stringify(started))
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId, dryRun: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  const plan = r.result
  assert.equal(plan.branch, 'second')
  assert.equal(plan.mainBranch, 'feat')
  assert.deepEqual(plan.sessions.map((x) => [x.title, x.carried]), [['Claude second', true]])
  assert.equal(plan.outgoing.branch, 'feat')
  assert.equal(plan.outgoing.worktreePath, defaultWorktreePath(s.app, 'feat'))
  const startedTitle = mainRow(s).sessions.find((x) => x.id === started.result.sessionId).title
  assert.deepEqual(plan.outgoing.sessions.map((x) => [x.title, x.carried]), [['Claude 1', true], ['Codex feat', false], [startedTitle, true]])
  const text = promotePrompt(plan).detail
  assert.match(text, /“feat” moves to its own worktree at /)
  assert.match(text, /Claude 1/)
  // Nothing changed.
  assert.equal(branchOf(s.app), 'feat')
  assert.ok(!existsSync(defaultWorktreePath(s.app, 'feat')))
})

test('promote while the main checkout is on another branch: that branch gets a worktree with its sessions and history; the incoming ones replace them', async (t) => {
  const s = await onFeatWithSecond(t)
  writeFileSync(join(projectDir(s.app), 'unrelated.jsonl'), '{}\n')
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(branchOf(s.app), 'second')
  const outPath = defaultWorktreePath(s.app, 'feat')
  assert.equal(branchOf(outPath), 'feat')
  assert.deepEqual(status(outPath), [])
  assert.ok(!existsSync(s.secondPath))
  const out = s.repo().worktrees.find((w) => !w.isMain && w.branch === 'feat')
  assert.ok(out, 'feat has a worktree row')
  assert.deepEqual(r.result.promotedOut, { worktreeId: out.id, branch: 'feat', path: out.path, moved: [CLAUDE_ID] })
  assert.deepEqual(out.sessions.map((x) => x.id), [CLAUDE_ID])
  assert.equal(out.sessions[0].branch, undefined)
  // The main checkout: its own session (started on main), the Codex one that can't follow, and the incoming one.
  const main = mainRow(s)
  assert.deepEqual(main.sessions.map((x) => x.id), [MAIN_ID, 'codex-feat', SECOND_ID])
  assert.equal(main.sessions.find((x) => x.id === SECOND_ID).branch, 'second')
  // feat's review draft went with it, second's (none) left the main checkout without one.
  assert.equal(out.review.comments.length, 1)
  assert.equal(main.review, undefined)
  assert.ok(r.result.notes.some((n) => /Codex feat/.test(n)), JSON.stringify(r.result.notes))
  // Histories: feat's session moved to its worktree's folder, second's into the main checkout's.
  assert.ok(existsSync(join(projectDir(outPath), `${CLAUDE_ID}.jsonl`)))
  assert.ok(!existsSync(join(projectDir(s.app), `${CLAUDE_ID}.jsonl`)))
  assert.ok(existsSync(join(projectDir(s.app), `${SECOND_ID}.jsonl`)))
  assert.ok(existsSync(join(projectDir(s.app), 'unrelated.jsonl')))
})

test('promote out: loaded sessions of the outgoing branch resume in its new worktree', async (t) => {
  const s = await onFeatWithSecond(t)
  assert.equal((await s.call('worktree.load', { projectId: s.projectId, worktreeId: s.mainId })).ok, true)
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId })
  assert.equal(r.ok, true, JSON.stringify(r))
  const out = s.repo().worktrees.find((w) => w.id === r.result.promotedOut.worktreeId)
  assert.equal(out.loaded, true)
  assert.ok(out.sessions.every((x) => x.ptyId))
  const resumed = s.spawned.filter((p) => p.opts.cwd === out.path)
  assert.equal(resumed.length, 1)
  assert.ok(mainRow(s).sessions.filter((x) => x.llm.provider === 'claude').every((x) => x.ptyId))
})

test('promote out: a failure after the outgoing worktree was added puts everything back', async (t) => {
  const s = await onFeatWithSecond(t)
  assert.equal((await s.call('worktree.load', { projectId: s.projectId, worktreeId: s.mainId })).ok, true)
  promoteTestHooks.afterApply = () => { throw new Error('boom') }
  t.after(() => { delete promoteTestHooks.afterApply })
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId })
  assert.equal(r.ok, false)
  assert.match(r.error.message, /boom/)
  assert.equal(branchOf(s.app), 'feat')
  assert.ok(!existsSync(defaultWorktreePath(s.app, 'feat')))
  assert.ok(existsSync(s.secondPath))
  const main = mainRow(s)
  assert.deepEqual(main.sessions.map((x) => x.id).sort(), [CLAUDE_ID, MAIN_ID, 'codex-feat'].sort())
  assert.ok(main.sessions.filter((x) => x.llm.provider === 'claude').every((x) => x.ptyId), 'the outgoing sessions resumed')
  assert.ok(existsSync(join(projectDir(s.app), `${CLAUDE_ID}.jsonl`)))
})

test('promote out is refused when the outgoing branch\'s worktree path exists, and nothing changes', async (t) => {
  const s = await onFeatWithSecond(t)
  mkdirSync(defaultWorktreePath(s.app, 'feat'))
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId })
  assert.equal(r.ok, false)
  assert.equal(r.error.code, 'CONFLICT')
  assert.match(r.error.message, /feat/)
  assert.equal(branchOf(s.app), 'feat')
  assert.ok(existsSync(s.secondPath))
})

test('no promote out when none of the main checkout\'s sessions belongs to its branch: as before', async (t) => {
  const s = await onFeatWithSecond(t)
  s.projects.apply(s.projectId, (d) => {
    const main = d.repositories[0].worktrees.find((w) => w.isMain)
    main.sessions = main.sessions.filter((x) => x.branch === 'main')
  })
  const dry = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId, dryRun: true })
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.equal(dry.result.outgoing, undefined)
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.secondId })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.result.promotedOut, undefined)
  assert.ok(!existsSync(defaultWorktreePath(s.app, 'feat')))
  assert.deepEqual(mainRow(s).sessions.map((x) => x.id), [MAIN_ID, SECOND_ID])
})

test('worktree.demote: the main checkout\'s sessions started on the default branch stay there', async (t) => {
  const s = await setup(t)
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.find((w) => w.isMain).sessions.find((x) => x.id === MAIN_ID).branch = 'main'
  })
  assert.equal((await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })).ok, true)
  git(s.app, 'add', 'staged.txt')
  const plan = await s.call('worktree.demote', { projectId: s.projectId, repoId: s.repoId, dryRun: true })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.deepEqual(plan.result.sessions.map((x) => [x.title, x.carried, x.kept ?? false]), [['Main Claude', false, true], ['Claude 1', true, false]])
  assert.match(demotePrompt(plan.result).detail, /“Main Claude” stays in the main checkout/)
  const r = await s.call('worktree.demote', { projectId: s.projectId, repoId: s.repoId })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.result.moved, [CLAUDE_ID])
  assert.deepEqual(mainRow(s).sessions.map((x) => x.id), [MAIN_ID])
  const created = s.repo().worktrees.find((w) => w.id === r.result.worktreeId)
  assert.deepEqual(created.sessions.map((x) => x.id), [CLAUDE_ID])
  assert.equal(created.sessions[0].branch, undefined)
})

test('a promote marks the main checkout\'s unmarked sessions (from before the mark) with the branch it leaves; they stay on a later promote out', async (t) => {
  const s = await setup(t)
  assert.equal(mainRow(s).sessions.find((x) => x.id === MAIN_ID).branch, undefined)
  assert.equal((await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })).ok, true)
  assert.equal(mainRow(s).sessions.find((x) => x.id === MAIN_ID).branch, 'main')
  git(s.app, 'add', '-A')
  git(s.app, 'commit', '-q', '-m', 'feat work')
  const made = await s.call('worktree.create', { projectId: s.projectId, repoId: s.repoId, branch: 'second', createBranch: true })
  assert.equal(made.ok, true, JSON.stringify(made))
  const r = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: made.result.worktreeId })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.result.promotedOut.moved, [CLAUDE_ID])
  assert.deepEqual(mainRow(s).sessions.map((x) => x.id), [MAIN_ID])
})
