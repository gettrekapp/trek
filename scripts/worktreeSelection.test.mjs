// scripts/worktreeSelection.test.mjs — which row the window shows and which instance it is (store.ts calls these)
import test from 'node:test'
import assert from 'node:assert/strict'
import { allWorktrees, instanceForInfo, repoOfWorktreeId, repoWorktrees, selectedWorktreeInfo } from '../src/renderer/src/worktreeSelection.ts'

const PRIMARY = '__primary__:r1'
export const project = () => ({
  name: 'p', version: 3, globalSessions: [],
  repositories: [
    { id: 'r1', name: 'one', path: '/r', worktrees: [{ id: 'w2', name: 'feat', path: '/r-feat', branch: 'feat' }, { id: 'km', name: 'one', path: '/r', branch: 'main' }] },
    { id: 'r2', name: 'two', path: '/s', worktrees: [] }
  ]
})
export const rows = () => [
  { worktreeId: 'wm', path: '/r', repoId: 'r1', isMain: true, branch: 'main' },
  { worktreeId: 'w2', path: '/r-feat', repoId: 'r1', isMain: false, branch: 'feat' },
  { worktreeId: 'km', path: '/r', repoId: 'r1', isMain: true, branch: 'main', worker: { id: 'wk', name: 'Box' } },
  { worktreeId: 'sm', path: '/s', repoId: 'r2', isMain: true, branch: 'main' }
]

test('the instances: the primary tab first, then the added worktrees; the repository of an instance id', () => {
  const p = project()
  assert.deepEqual(repoWorktrees(p.repositories[0]).map((w) => w.id), [PRIMARY, 'w2', 'km'])
  assert.equal(allWorktrees(p).length, 4)
  assert.equal(repoOfWorktreeId(p, 'km')?.id, 'r1')
  assert.equal(repoOfWorktreeId(p, '__primary__:r2')?.id, 'r2')
})

test("instanceForInfo: home's main row is the primary tab; a worker's main row is its own instance", () => {
  const p = project()
  const [homeMain, feat, workerMain] = rows()
  assert.equal(instanceForInfo(p, homeMain)?.id, PRIMARY)
  assert.equal(instanceForInfo(p, feat)?.id, 'w2')
  assert.equal(instanceForInfo(p, workerMain)?.id, 'km')
})

test("selectedWorktreeInfo: a selection of no row falls back to its repository's main row, home's", () => {
  assert.equal(selectedWorktreeInfo(project(), rows(), null, null)?.worktreeId, 'wm')
})
