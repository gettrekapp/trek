// scripts/workerStackPromote.test.mjs — 2c-2b, the worker's side: stack.usageInternal and worktree.primaryFree (home's link
// token only, in a worker project), a strict promote with the default teardown, a demote that expects a branch and carries
// named sessions
import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchV2 } from '../server/src/v2.ts'
import { setup as machineSetup, skip } from './machineHarness.mjs'
import { git, setup as promoteSetup } from './promoteFixture.mjs'

/**
 * The context a call signed in with `token` has (as a connection's tokenName). The store keeps its methods (its
 * prototype); only `config` is this test's copy, with both tokens: home's link (marked as server.mintWorkerToken marks it)
 * and a desktop's
 */
const signedIn = (ctx, token) => {
  const store = Object.create(ctx.store)
  const tokens = [...(ctx.store.config.tokens ?? []), { name: 'link', hash: 'h', createdAt: 'x', homeLink: true }, { name: 'laptop', hash: 'h2', createdAt: 'x' }]
  Object.defineProperty(store, 'config', { value: { ...ctx.store.config, tokens } })
  return { ...ctx, store, tokenName: token }
}
const asHomeLink = (ctx) => signedIn(ctx, 'link')
const asDesktop = (ctx) => signedIn(ctx, 'laptop')

/** The project becomes a worker's hidden project (as worker.bind makes it) */
const makeWorkerProject = (s) => s.projects.apply(s.projectId, (d) => { d.workerOf = { serverId: 'home-sid', projectId: 'hp' } })

const refusedWith = (out, code, message) => assert.deepEqual([out.error?.code, out.error?.message], [code, message], JSON.stringify(out))

test("stack.usageInternal: home's link counts this server's starting stacks; any other caller is UNAUTHORIZED", { skip }, async (t) => {
  const s = await machineSetup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  makeWorkerProject(s)
  const link = asHomeLink(s.ctx)
  assert.deepEqual((await s.call('stack.usageInternal', { projectId: s.projectId }, link)).result, { running: 0 })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  assert.equal((await s.call('stack.up', { ...ref, starter: false })).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.deepEqual((await s.call('stack.usageInternal', { projectId: s.projectId }, link)).result, { running: 1 })
  const why = 'only the home server this worker is attached to can count dev stacks here'
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }), 'UNAUTHORIZED', why)
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }, asDesktop(s.ctx)), 'UNAUTHORIZED', why)
})

test("stack.usageInternal: a desktop token is refused before the project is looked up; home's link only reaches a worker project", { skip }, async (t) => {
  const s = await machineSetup(t)
  const why = 'only the home server this worker is attached to can count dev stacks here'
  refusedWith(await s.call('stack.usageInternal', { projectId: 'nope' }, asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  // This server's own (user-visible) project: not a place home's link counts in
  refusedWith(await s.call('stack.usageInternal', { projectId: s.projectId }, asHomeLink(s.ctx)), 'NOT_FOUND', `No worker project with id "${s.projectId}"`)
  assert.equal((await s.call('stack.usageInternal', {}, asHomeLink(s.ctx))).error?.code, 'BAD_REQUEST')
})

test("stack.usage: server 'home' (or none) is this server's; a worker id with no hub is NOT_FOUND", { skip }, async (t) => {
  const s = await machineSetup(t)
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: null })
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId, server: 'home' })).result, { running: 0, max: null })
  refusedWith(await s.call('stack.usage', { projectId: s.projectId, server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await s.call('stack.usage', { projectId: s.projectId, server: 7 })).error?.code, 'BAD_REQUEST')
})

test("worktree.primaryFree: free while the main checkout is clean on its default branch; home's link in a worker project only", async (t) => {
  const s = await promoteSetup(t)
  const why = 'only the home server this worker is attached to can check the main checkout here'
  const ask = (ctx, extra = {}) => dispatchV2('worktree.primaryFree', { projectId: s.projectId, repoId: s.repoId, ...extra }, ctx)
  // Not a worker project yet: home's link is NOT_FOUND, a desktop UNAUTHORIZED
  refusedWith(await ask(asHomeLink(s.ctx)), 'NOT_FOUND', `No worker project with id "${s.projectId}"`)
  refusedWith(await ask(asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  makeWorkerProject(s)
  const link = asHomeLink(s.ctx)
  assert.deepEqual((await ask(link)).result, { free: true })
  refusedWith(await ask(s.ctx), 'UNAUTHORIZED', why)
  refusedWith(await ask(asDesktop(s.ctx)), 'UNAUTHORIZED', why)
  refusedWith(await ask(asDesktop(s.ctx), { server: 'wk1' }), 'UNAUTHORIZED', why)
  refusedWith(await ask(link, { server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await ask(link, { repoId: 7 })).error?.code, 'BAD_REQUEST')
  git(s.app, 'checkout', '-q', '-b', 'side')
  await s.poller.refresh(s.app)
  assert.deepEqual((await ask(link)).result, { free: false }, 'off the default branch')
})

test("worktree.promote strict with teardown 'default': goes through, says ignoredCount; 'default' with dryRun and a bad strict are refused", async (t) => {
  const s = await promoteSetup(t)
  const ref = { projectId: s.projectId, worktreeId: s.worktreeId }
  assert.equal((await s.call('worktree.promote', { ...ref, dryRun: true, teardown: 'default' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.promote', { ...ref, strict: 'yes' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.promote', { ...ref, teardown: 'all' })).error?.code, 'BAD_REQUEST')
  const out = await s.call('worktree.promote', { ...ref, strict: true, teardown: 'default' })
  assert.equal(out.ok, true, JSON.stringify(out.error))
  assert.equal(out.result.worktreeId, s.mainId)
  assert.equal(out.result.ignoredCount, 1, 'ignored/local.db was deleted with the worktree')
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'feat')
})

test('worktree.promote strict: refuses a main checkout off its default branch', async (t) => {
  const s = await promoteSetup(t)
  git(s.app, 'checkout', '-q', '-b', 'side')
  await s.poller.refresh(s.app)
  const out = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId, strict: true, teardown: 'default' })
  assert.deepEqual([out.error?.code, out.error?.message], ['CONFLICT', `the main checkout ${s.app} isn't on main`])
  const dry = await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId, strict: true, dryRun: true })
  assert.equal(dry.error?.code, 'CONFLICT', 'a strict dry run checks the same')
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'side')
})

test('worktree.demote: expectBranch refuses a main checkout on another branch (primaryMoved); carry picks the sessions that follow', async (t) => {
  const s = await promoteSetup(t)
  assert.equal((await s.call('worktree.promote', { projectId: s.projectId, worktreeId: s.worktreeId })).ok, true)
  const ref = { projectId: s.projectId, repoId: s.repoId }
  const moved = await s.call('worktree.demote', { ...ref, expectBranch: 'other' })
  assert.deepEqual([moved.error?.code, moved.error?.details?.reason], ['CONFLICT', 'primaryMoved'])
  const movedDry = await s.call('worktree.demote', { ...ref, expectBranch: 'other', dryRun: true })
  assert.deepEqual([movedDry.error?.code, movedDry.error?.details?.reason], ['CONFLICT', 'primaryMoved'])
  assert.equal((await s.call('worktree.demote', { ...ref, carry: 'x' })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, carry: [7] })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, carry: Array(1001).fill('s') })).error?.code, 'BAD_REQUEST')
  assert.equal((await s.call('worktree.demote', { ...ref, expectBranch: 7 })).error?.code, 'BAD_REQUEST')
  refusedWith(await s.call('worktree.demote', { ...ref, server: 'wk1' }), 'NOT_FOUND', 'no worker wk1 in this project')
  assert.equal((await s.call('worktree.demote', { ...ref, server: 3 })).error?.code, 'BAD_REQUEST')
  const before = s.repo().worktrees.find((w) => w.isMain).sessions.map((x) => x.id)
  assert.ok(before.length > 0, 'the promote moved sessions to the main checkout')
  const out = await s.call('worktree.demote', { ...ref, server: 'home', expectBranch: 'feat', carry: [] })
  assert.equal(out.ok, true, JSON.stringify(out.error))
  assert.deepEqual(out.result.moved, [], "carry [] moves none of the main checkout's sessions")
  assert.deepEqual(s.repo().worktrees.find((w) => w.isMain).sessions.map((x) => x.id).sort(), [...before].sort())
  assert.equal(git(s.app, 'branch', '--show-current').trim(), 'main')
})
