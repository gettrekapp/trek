// scripts/serverStackUsage.test.mjs — stack.usage: the project's starting and running dev stacks against its
// maxRunningStacks. Stub stack.sh and docker first on PATH (scripts/machineHarness.mjs); no real stack runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { calls, git, refused, setup, skip } from './machineHarness.mjs'

test('stack.usage counts the project\'s starting stacks against its limit', { skip }, async (t) => {
  const s = await setup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  s.projects.apply(s.projectId, (d) => {
    d.settings.maxRunningStacks = 2
  })
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: 2 })
  assert.equal((await s.call('stack.up', { ...ref, starter: false })).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 1, max: 2 })
  assert.equal(calls().filter((c) => c.startsWith('stack|')).length, 1, 'usage runs no stack.sh')
})

test('stack.usage without a limit has max null; a project that is not there is refused', { skip }, async (t) => {
  const s = await setup(t)
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 0, max: null })
  refused(await s.call('stack.usage', { projectId: 'nope' }), 'NOT_FOUND')
})

test('a worktree without stack.sh and a missing one are not counted', { skip }, async (t) => {
  const s = await setup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  // One worktree with no stack.sh, one whose folder is gone (the poller marks it missing).
  const bare = `${s.a}-bare`
  git(s.a, 'worktree', 'add', '-q', '--detach', bare)
  rmSync(join(bare, 'docker'), { recursive: true, force: true })
  await s.poller.refresh(s.a)
  // A worktree row whose folder is gone, marked missing (it would run no stack.sh whatever its path holds).
  s.projects.apply(s.projectId, (d) => {
    d.repositories[0].worktrees.push({ id: 'gone', name: 'gone', path: s.feature, branch: 'gone', isMain: false, missing: true, loaded: false, sessions: [] })
  })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  assert.equal((await s.call('stack.up', { ...ref, starter: false })).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.deepEqual((await s.call('stack.usage', { projectId: s.projectId })).result, { running: 1, max: null })
})

test('stack.usage on a server with no machine services is NOT_FOUND', { skip }, async (t) => {
  const s = await setup(t)
  const res = await s.call('stack.usage', { projectId: s.projectId }, { ...s.ctx, machine: undefined })
  refused(res, 'NOT_FOUND')
  assert.match(res.error.message, /no machine services/)
})

test('stack.up, stack.down, stack.destroy and a maxRunningStacks change nudge the workflows\' stack queue', { skip }, async (t) => {
  const s = await setup(t, { stackBody: 'if [ "$1" = up ]; then sleep 30; fi' })
  const ref = { projectId: s.projectId, worktreeId: s.worktreeAt(s.feature).id }
  const nudges = []
  const ctx = { ...s.ctx, workflows: { onStackChange: (projectId) => { nudges.push(projectId); return Promise.resolve() } } }
  assert.equal((await s.call('stack.up', { ...ref, starter: false }, ctx)).ok, true)
  t.after(() => s.call('stack.down', ref))
  assert.equal((await s.call('stack.down', ref, ctx)).ok, true)
  assert.equal((await s.call('stack.destroy', ref, ctx)).ok, true)
  assert.deepEqual(nudges, [s.projectId, s.projectId, s.projectId])
  assert.equal((await s.call('project.updateSettings', { projectId: s.projectId, settings: { maxRunningStacks: 2 } }, ctx)).ok, true)
  assert.equal((await s.call('project.updateSettings', { projectId: s.projectId, settings: { dockerFavorites: [] } }, ctx)).ok, true)
  assert.deepEqual(nudges, [s.projectId, s.projectId, s.projectId, s.projectId])
})
