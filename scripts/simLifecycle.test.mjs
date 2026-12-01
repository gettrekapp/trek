// scripts/simLifecycle.test.mjs — a worktree's own simulator in its teardown, an unticked remove, and the start-up
// orphan sweep (iOS Simulator S3), over a fake host and helper.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwned } from '../plugins/sim/server/owned.ts'
import { createDevices } from '../plugins/sim/server/devices.ts'
import { simLifecycle, destroyLabel } from '../plugins/sim/server/lifecycle.ts'
import { sweepOrphans } from '../plugins/sim/server/sweep.ts'

const wt = (over = {}) => ({ id: 'w1', repoId: 'r', repoPath: '/r', path: '/r-b', branch: 'b', present: true, ...over })
const ctx = { projectId: 'p', caller: 'main' }

/** owned + devices over a fake helper (`fail`: op → error code) and host (`worktrees`, the project device U1) */
function rig({ fail = {}, worktrees = () => [wt()], projectDevice = 'U1', enabled = () => true } = {}) {
  const owned = createOwned({ file: join(mkdtempSync(join(tmpdir(), 'trek-sim-lc-')), 'devices.json'), log: () => {} })
  const calls = []
  const helper = {
    request: async (op, params) => {
      calls.push({ op, ...params })
      if (fail[op]) throw Object.assign(new Error(`${op} ${fail[op]}`), { code: fail[op] })
      return {}
    },
    onEvent: () => () => {},
    onRestart: () => () => {}
  }
  const logs = []
  const emitted = []
  const host = {
    repos: (projectId) => {
      if (projectId !== 'p') throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
      return [{ id: 'r', path: '/r', name: 'a' }]
    },
    isEnabled: enabled,
    repoSettings: () => ({ projectDevice }),
    worktrees,
    emit: (projectId, event, data) => (emitted.push({ projectId, event, data }), 1),
    emitAll: () => 0,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }
  }
  const devices = createDevices(host, helper, owned)
  const deps = { host, owned, devices, log: (m) => logs.push(m), emit: (projectId, worktreeId) => emitted.push({ projectId, worktreeId }) }
  return { owned, devices, calls, logs, emitted, host, deps, lc: simLifecycle(deps) }
}
const add = (o, udid, over = {}) => o.add({ udid, projectId: 'p', repoId: 'r', branch: 'b', name: `Trek – a – ${udid}`, ...over })

test('plan: a destroy item only for a branch with an own device, on remove and move, not promote; no helper call', async () => {
  const r = rig()
  assert.deepEqual(await r.lc.plan(ctx, wt(), 'remove'), [])
  add(r.owned, 'C1')
  assert.deepEqual(await r.lc.plan(ctx, wt(), 'remove'), [{ id: 'destroy', label: destroyLabel('Trek – a – C1'), checked: true }])
  assert.equal(destroyLabel('n'), 'Delete this worktree\'s simulator “n”')
  assert.equal((await r.lc.plan(ctx, wt(), 'move')).length, 1)
  assert.deepEqual(await r.lc.plan(ctx, wt(), 'promote'), [])
  assert.deepEqual(await r.lc.plan(ctx, wt({ branch: null }), 'remove'), [])
  assert.deepEqual(await r.lc.plan({ projectId: 'other', caller: 'main' }, wt(), 'remove'), [])
  assert.deepEqual(r.calls, [])
})

test('teardown ticked: deletes the device and the record; a missing device counts as deleted', async () => {
  const r = rig()
  add(r.owned, 'C1')
  await r.lc.teardown(ctx, wt(), 'remove', ['destroy'])
  assert.deepEqual(r.calls, [{ op: 'delete', udid: 'C1' }])
  assert.equal(r.owned.all().length, 0)
  assert.deepEqual(r.emitted, [{ projectId: 'p', worktreeId: 'w1' }])
  const r2 = rig({ fail: { delete: 'NOT_FOUND' } })
  add(r2.owned, 'C2')
  await r2.lc.teardown(ctx, wt(), 'move', ['destroy'])
  assert.equal(r2.owned.all().length, 0)
})

test('teardown: a failed delete never throws; the record stays for the sweep through that remove\'s event, once', async () => {
  const r = rig({ fail: { delete: 'UNAVAILABLE' }, worktrees: () => [] })
  add(r.owned, 'C1')
  await r.lc.teardown(ctx, wt(), 'remove', ['destroy'])
  assert.equal(r.owned.all().length, 1)
  assert.match(r.logs.join('\n'), /couldn't delete/)
  await r.lc.removed({ kind: 'worktree.removed', projectId: 'p', repoId: 'r', worktreeId: 'w1', branch: 'b', at: 1 })
  assert.equal(r.owned.all().length, 1, 'kept for the sweep')
  // One-shot: a later removal of the branch (not the one that failed) forgets it.
  await r.lc.removed({ kind: 'worktree.removed', projectId: 'p', repoId: 'r', worktreeId: 'w9', branch: 'b', at: 2 })
  assert.equal(r.owned.all().length, 0)
})

test('teardown never deletes a project device', async () => {
  const r = rig()
  add(r.owned, 'U1')
  await r.lc.teardown(ctx, wt(), 'remove', ['destroy'])
  assert.deepEqual(r.calls, [])
  assert.equal(r.owned.all().length, 0)
})

test('an unticked remove (worktree.removed, no teardown): Trek forgets the device and leaves it on the Mac', async () => {
  const r = rig({ worktrees: () => [] })
  add(r.owned, 'C1')
  await r.lc.removed({ kind: 'worktree.removed', projectId: 'p', repoId: 'r', worktreeId: 'w1', branch: 'b', at: 1 })
  assert.deepEqual(r.calls, [])
  assert.equal(r.owned.all().length, 0)
  assert.deepEqual(r.emitted, [{ projectId: 'p', worktreeId: 'w1' }])
})

test('worktree.removed keeps the record while another present worktree has the branch, and ignores other events', async () => {
  const r = rig({ worktrees: () => [wt({ id: 'w2' })] })
  add(r.owned, 'C1')
  await r.lc.removed({ kind: 'worktree.removed', projectId: 'p', repoId: 'r', worktreeId: 'w1', branch: 'b', at: 1 })
  await r.lc.removed({ kind: 'worktree.created', projectId: 'p', repoId: 'r', worktreeId: 'w1', branch: 'b', at: 1 })
  assert.equal(r.owned.all().length, 1)
})

test('sweep: deletes records with no worktree row on the branch; a missing row keeps its device', async () => {
  const r = rig({
    worktrees: (projectId) => {
      if (projectId !== 'p') throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
      return [wt(), wt({ id: 'w2', branch: 'missing', present: false })]
    }
  })
  add(r.owned, 'K')
  add(r.owned, 'G', { branch: 'gone' })
  add(r.owned, 'M', { branch: 'missing' })
  await sweepOrphans({ ...r.deps, listed: async () => [{ udid: 'K' }, { udid: 'G' }, { udid: 'M' }] })
  assert.deepEqual(r.calls.map((c) => c.udid).sort(), ['G'])
  assert.deepEqual(r.owned.all().map((x) => x.udid), ['K', 'M'])
})

test('sweep: a record whose device is gone is dropped without a delete; a failed delete keeps the record', async () => {
  const r = rig({ fail: { delete: 'FAILED' }, worktrees: () => [] })
  add(r.owned, 'X', { branch: 'gone' })
  add(r.owned, 'Y', { branch: 'gone2' })
  await sweepOrphans({ ...r.deps, listed: async () => [{ udid: 'Y' }] })
  assert.deepEqual(r.calls.map((c) => c.udid), ['Y'])
  assert.deepEqual(r.owned.all().map((x) => x.udid), ['Y'])
})

test('sweep: the helper unavailable (list fails) changes nothing; a project device is never deleted', async () => {
  const r = rig({ worktrees: () => [] })
  add(r.owned, 'X', { branch: 'gone' })
  await sweepOrphans({ ...r.deps, listed: async () => { throw new Error('unavailable') } })
  assert.equal(r.owned.all().length, 1)
  const r2 = rig({ worktrees: () => [] })
  add(r2.owned, 'U1', { branch: 'gone' })
  await sweepOrphans({ ...r2.deps, listed: async () => [{ udid: 'U1' }] })
  assert.deepEqual(r2.calls, [])
  assert.equal(r2.owned.all().length, 0)
})

test('sweep: a worktrees() failure other than NOT_FOUND keeps the record', async () => {
  const r = rig({ worktrees: () => { throw new Error('boom') } })
  add(r.owned, 'X')
  await sweepOrphans({ ...r.deps, listed: async () => [{ udid: 'X' }] })
  assert.deepEqual(r.calls, [])
  assert.equal(r.owned.all().length, 1)
})

test('sweep: the plugin off for the project: a gone worktree\'s device is forgotten, not deleted', async () => {
  const r = rig({ worktrees: () => [], enabled: () => false })
  add(r.owned, 'X', { branch: 'gone' })
  await sweepOrphans({ ...r.deps, listed: async () => [{ udid: 'X' }] })
  assert.deepEqual(r.calls, [])
  assert.equal(r.owned.all().length, 0)
  assert.match(r.logs.join('\n'), /off/)
})

test('sweep: a row that switched branch (its worktree id) or any detached row of the repository keeps the device', async () => {
  const switched = rig({ worktrees: () => [wt({ id: 'w1', branch: 'other' })] })
  add(switched.owned, 'S', { worktreeId: 'w1' })
  await sweepOrphans({ ...switched.deps, listed: async () => [{ udid: 'S' }] })
  assert.deepEqual(switched.calls, [])
  assert.equal(switched.owned.all().length, 1)
  const detached = rig({ worktrees: () => [wt({ id: 'w7', branch: null })] })
  add(detached.owned, 'D')
  await sweepOrphans({ ...detached.deps, listed: async () => [{ udid: 'D' }] })
  assert.deepEqual(detached.calls, [])
  assert.equal(detached.owned.all().length, 1)
  // Another repository's detached row doesn't count.
  const elsewhere = rig({ worktrees: () => [wt({ id: 'w7', repoId: 'r2', branch: null })] })
  add(elsewhere.owned, 'E')
  await sweepOrphans({ ...elsewhere.deps, listed: async () => [{ udid: 'E' }] })
  assert.deepEqual(elsewhere.calls.map((c) => c.udid), ['E'])
})

test('sweep: a project not found is only deleted when still gone at a start 24 h after it was first missed', async () => {
  let projectThere = false
  const r = rig({
    worktrees: (projectId) => {
      if (projectId !== 'p' || !projectThere) throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
      return [wt()]
    }
  })
  add(r.owned, 'P', { branch: 'gone' })
  const listed = async () => [{ udid: 'P' }]
  const H = 3_600_000
  await sweepOrphans({ ...r.deps, listed, now: () => 1000 })
  assert.deepEqual(r.calls, [])
  assert.equal(r.owned.byUdid('P').goneSince, 1000)
  await sweepOrphans({ ...r.deps, listed, now: () => 1000 + 23 * H })
  assert.deepEqual(r.calls, [])
  // Found again: the mark is cleared (the branch has no row: deleted as an ordinary orphan would be, so give it one)
  projectThere = true
  r.owned.remove('P')
  add(r.owned, 'P', { branch: 'b' })
  r.owned.markGone('P')
  await sweepOrphans({ ...r.deps, listed, now: () => 2000 })
  assert.equal(r.owned.byUdid('P').goneSince, undefined)
  projectThere = false
  await sweepOrphans({ ...r.deps, listed, now: () => 5000 })
  assert.equal(r.owned.byUdid('P').goneSince, 5000)
  await sweepOrphans({ ...r.deps, listed, now: () => 5000 + 25 * H })
  assert.deepEqual(r.calls.map((c) => c.udid), ['P'])
  assert.equal(r.owned.all().length, 0)
})

test('a failed ticked delete with no remove after it, then a re-planned unticked remove: the record is forgotten', async () => {
  const r = rig({ fail: { delete: 'UNAVAILABLE' }, worktrees: () => [] })
  add(r.owned, 'C1')
  await r.lc.teardown(ctx, wt(), 'remove', ['destroy'])
  assert.equal(r.owned.all().length, 1)
  // (git refused the remove: no worktree.removed.) The next remove dialog plans again, unticked:
  assert.equal((await r.lc.plan(ctx, wt(), 'remove')).length, 1)
  await r.lc.removed({ kind: 'worktree.removed', projectId: 'p', repoId: 'r', worktreeId: 'w1', branch: 'b', at: 3 })
  assert.equal(r.owned.all().length, 0)
})
