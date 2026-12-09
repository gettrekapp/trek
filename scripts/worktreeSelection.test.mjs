// scripts/worktreeSelection.test.mjs — which row the window shows and which instance it is (store.ts calls these)
import test from 'node:test'
import assert from 'node:assert/strict'
import { allWorktrees, instanceForInfo, instanceIdOfRow, repoOfWorktreeId, repoWorktrees, rowFor, selectTarget, selectedWorktreeInfo } from '../src/renderer/src/worktreeSelection.ts'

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

const hostOf = (list) => ({ 'r1 local': list.filter((w) => w.repoId === 'r1'), 'r2 local': list.filter((w) => w.repoId === 'r2') })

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

test("selectTarget: a row by its v2 id; home's main by the primary id; a worker's main at home's path stays the worker's", () => {
  const p = project()
  const host = hostOf(rows())
  assert.deepEqual(selectTarget(p, host, 'w2'), { selected: { worktreeId: 'w2', path: '/r-feat', repoId: 'r1' }, activeWorktreeId: 'w2' })
  assert.deepEqual(selectTarget(p, host, PRIMARY), { selected: { worktreeId: 'wm', path: '/r', repoId: 'r1' }, activeWorktreeId: PRIMARY })
  assert.deepEqual(selectTarget(p, host, 'wm'), { selected: { worktreeId: 'wm', path: '/r', repoId: 'r1' }, activeWorktreeId: PRIMARY })
  // The worker's server rides along, so its path hint never names home's row at that path
  assert.deepEqual(selectTarget(p, host, 'km'), { selected: { worktreeId: 'km', path: '/r', repoId: 'r1', serverId: 'wk' }, activeWorktreeId: 'km' })
  assert.deepEqual(selectTarget(p, host, 'nope'), { selected: null, activeWorktreeId: null })
})

test('selectTarget: an instance git has not listed yet is selected by its instance id', () => {
  const p = project()
  p.repositories[0].worktrees.push({ id: 'w9', name: 'new', path: '/r-new' })
  assert.deepEqual(selectTarget(p, hostOf(rows()), 'w9'), { selected: { worktreeId: 'w9', path: '/r-new', repoId: 'r1' }, activeWorktreeId: 'w9' })
})

test("instanceIdOfRow and rowFor: the primary tab only for home's main row", () => {
  const [homeMain, feat, workerMain] = rows()
  assert.equal(instanceIdOfRow(homeMain), PRIMARY)
  assert.equal(instanceIdOfRow(feat), 'w2')
  assert.equal(instanceIdOfRow(workerMain), 'km')
  assert.equal(rowFor(project(), hostOf(rows()), PRIMARY)?.worktreeId, 'wm')
  assert.equal(rowFor(project(), hostOf(rows()), 'km')?.worker?.name, 'Box')
})

test("selectedWorktreeInfo by id: home's main stays home's next to a worker's main at its path; a gone id falls back to home's main", () => {
  const p = project()
  // The worker's main row listed first: a path lookup would find it for home's selection.
  const workerFirst = [rows()[2], ...rows().filter((w) => w.worktreeId !== 'km')]
  assert.equal(selectedWorktreeInfo(p, workerFirst, { worktreeId: 'wm', path: '/r', repoId: 'r1' }, PRIMARY)?.worktreeId, 'wm')
  assert.equal(selectedWorktreeInfo(p, rows(), { worktreeId: 'km', path: '/r', repoId: 'r1' }, 'km')?.worktreeId, 'km')
  assert.equal(selectedWorktreeInfo(p, workerFirst, { worktreeId: 'gone', path: '/r', repoId: 'r1' }, null)?.worktreeId, 'wm')
  assert.equal(selectedWorktreeInfo(p, rows(), { worktreeId: PRIMARY, repoId: 'r1' }, PRIMARY)?.worktreeId, 'wm', 'an instance id before its row')
  assert.equal(selectedWorktreeInfo(p, rows(), { worktreeId: 'gone', repoId: 'r2' }, null)?.worktreeId, 'sm', "never another repository's")
})

test("an attention or terminal jump to a worker's session (setActiveWorktree with its instance id) shows the worker's row, not home's at the same path", () => {
  const p = project()
  const host = hostOf(rows())
  // store.setActiveWorktree(id) sets what selectTarget answers; the detail then shows selectedWorktreeInfo's row.
  const { selected, activeWorktreeId } = selectTarget(p, host, 'km')
  assert.equal(activeWorktreeId, 'km')
  assert.equal(selectedWorktreeInfo(p, rows(), selected, activeWorktreeId)?.worker?.name, 'Box')
  // And a jump to home's primary tab shows home's main row, with the worker's main listed first.
  const workerFirst = [rows()[2], ...rows().filter((w) => w.worktreeId !== 'km')]
  const home = selectTarget(p, hostOf(workerFirst), PRIMARY)
  assert.equal(selectedWorktreeInfo(p, workerFirst, home.selected, home.activeWorktreeId)?.worktreeId, 'wm')
})
