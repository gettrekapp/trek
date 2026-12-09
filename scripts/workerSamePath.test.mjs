// scripts/workerSamePath.test.mjs — a worker whose clone is at home's path (a second Mac with the same folder layout),
// end to end below the window: the real overlay, projector, selection helpers and window backend. The UI smoke can't
// give two servers one clone path on one machine (plan D6), so these are its checks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { composeWithIndex } from '../server/src/workers/overlay.ts'
import { projectV2, reconcileView } from '../src/renderer/src/v2/projector.ts'
import { selectTarget, selectedWorktreeInfo } from '../src/renderer/src/worktreeSelection.ts'
import { worktreeKey } from '../src/shared/types.ts'
import { setup } from './v2BackendHarness.mjs'

const s = (id) => ({ id, title: id, llm: { provider: 'claude' }, status: 'idle', queue: [] })
const w = (id, path, branch, extra = {}) => ({ id, name: branch, path, branch, isMain: false, loaded: false, sessions: [], ...extra })
const home = () => ({
  id: 'hp', name: 'Home', settings: { worktreeOrder: ['hr /Users/me/app-feat', 'hr /Users/me/app'] }, globalSessions: [],
  repositories: [{ id: 'hr', name: 'app', path: '/Users/me/app', branchData: {}, worktrees: [w('hmain', '/Users/me/app', 'main', { isMain: true }), w('hfeat', '/Users/me/app-feat', 'feat', { sessions: [s('hs')] })] }],
  workers: [{ id: 'k1', url: 'ws://x', name: 'Mac mini', accepting: true }]
})
const worker = () => ({
  id: 'wp', name: 'Home · worker', settings: {}, globalSessions: [], workerOf: { serverId: 's', projectId: 'hp' },
  repositories: [{ id: 'wr', name: 'app', path: '/Users/me/app', branchData: {}, worktrees: [w('kmain', '/Users/me/app', 'main', { isMain: true }), w('kfeat', '/Users/me/app-feat', 'feat-b', { sessions: [s('ks')] })] }]
})
const combined = () => composeWithIndex(home(), [{ workerId: 'k1', name: 'Mac mini', index: 1, project: worker(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined).project

test('both main checkout rows and both worktrees show, each with its own id and key', () => {
  const { slice, ids, orderMigrated } = projectV2(combined())
  const rows = slice.hostWorktrees['hr local']
  assert.deepEqual(rows.map((r) => `${r.worktreeId}:${r.path}:${r.worker?.name ?? 'home'}`), [
    'hmain:/Users/me/app:home', 'hfeat:/Users/me/app-feat:home', 'kmain:/Users/me/app:Mac mini', 'kfeat:/Users/me/app-feat:Mac mini'
  ])
  assert.equal(new Set(rows.map(worktreeKey)).size, 4, 'four sidebar keys')
  assert.deepEqual(['hmain', 'kmain', 'kfeat'].map((id) => ids.legacyByWorktree[id]), ['__primary__:hr', 'kmain', 'kfeat'])
  // The legacy path order names home's rows, and asks to be written back
  assert.deepEqual(slice.project.worktreeOrder, ['id:hfeat', 'id:hmain'])
  assert.equal(orderMigrated, true)
})

test("clicking each main checkout selects it; the detail's row names the right server; a patch keeps it", () => {
  const { slice } = projectV2(combined())
  const rows = slice.hostWorktrees['hr local']
  for (const [id, server] of [['hmain', undefined], ['kmain', 'Mac mini'], ['kfeat', 'Mac mini'], ['hfeat', undefined]]) {
    const picked = selectTarget(slice.project, slice.hostWorktrees, id)
    const shown = selectedWorktreeInfo(slice.project, rows, picked.selected, picked.activeWorktreeId)
    assert.equal(shown?.worktreeId, id)
    assert.equal(shown?.worker?.name, server)
    const again = reconcileView({ activeWorktreeId: picked.activeWorktreeId, selected: picked.selected, activeTerminal: {} }, projectV2(combined()))
    assert.deepEqual(again.selected, picked.selected, `${id} stays selected after a patch`)
    assert.equal(again.activeWorktreeId, picked.activeWorktreeId)
  }
})

test("Discard and Promote on the worker's rows name the worker's rows; home's name home's", async () => {
  const { slice, ids } = projectV2(combined())
  const replies = { 'worktree.promote': (p) => (p.dryRun ? { canPromote: false, reasons: ['test'] } : {}) }
  const { backend, calls, idMap } = setup({ replies, state: { project: slice.project, hostWorktrees: slice.hostWorktrees } })
  idMap.worktrees = ids.worktrees
  idMap.sessions = ids.sessions
  idMap.legacyByWorktree = ids.legacyByWorktree
  const rows = slice.hostWorktrees['hr local']
  const kfeat = rows.find((r) => r.worktreeId === 'kfeat')
  await backend.git.discard(kfeat, ['a.txt'])
  await backend.git.discard(rows.find((r) => r.worktreeId === 'hfeat'))
  await backend.stacks.status(rows.find((r) => r.worktreeId === 'kmain'))
  await backend.worktrees.promote(kfeat, slice.project.repositories[0].worktrees.find((i) => i.id === 'kfeat')).catch(() => {})
  assert.deepEqual(calls.filter(([m]) => m !== 'worktree.teardownPlan').slice(0, 4).map(([m, p]) => [m, p.worktreeId]), [
    ['worktree.discard', 'kfeat'],
    ['worktree.discard', 'hfeat'],
    ['stack.status', 'kmain'],
    ['worktree.promote', 'kfeat']
  ])
})

test("F1: a path-keyed (older) client is sent the project without the worker's rows at home's paths: a path maps to home's row only", async () => {
  const { legacyPathView } = await import('../server/src/workers/overlay.ts')
  const { connectionView, LEGACY_PATH_VIEW } = await import('../server/src/clientViews.ts')
  assert.equal(connectionView([]), LEGACY_PATH_VIEW, 'no rowsById in its hello')
  const sent = legacyPathView(combined())
  const rows = sent.repositories[0].worktrees
  assert.deepEqual(rows.map((r) => `${r.id}:${r.path}`), ['hmain:/Users/me/app', 'hfeat:/Users/me/app-feat'])
  // The old projector's path → row map (last wins) gives home's ids back
  const byPath = new Map(rows.map((r) => [r.path, r.id]))
  assert.deepEqual([byPath.get('/Users/me/app'), byPath.get('/Users/me/app-feat')], ['hmain', 'hfeat'])
  // This desktop declares rowsById and gets the whole view
  assert.equal(connectionView(['rowsById']), undefined)
})
