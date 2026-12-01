// scripts/simDevices.test.mjs — the sim plugin's device resolution over a fake helper and host (iOS Simulator S3):
// a list asked before an own-on that answers after it doesn't drop the new device; the project device is never deleted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevices } from '../plugins/sim/server/devices.ts'
import { createOwned } from '../plugins/sim/server/owned.ts'

const U1 = { udid: 'U1', name: 'iPhone', state: 'shutdown', runtime: 'iOS 27.2', deviceType: 'iPhone 17 Pro' }

function rig({ projectDevice = 'U1', busy = [], settings = {} } = {}) {
  const owned = createOwned({ file: join(mkdtempSync(join(tmpdir(), 'trek-sim-devices-')), 'devices.json'), log: () => {} })
  const listed = [{ ...U1 }]
  const requests = []
  /** Lists answered by the test: each call to `list` waits on the next one it releases */
  const heldLists = []
  let holdLists = false
  let made = 0
  const helper = {
    request: async (op, params) => {
      requests.push({ op, ...params })
      if (op === 'list') {
        const snapshot = listed.map((d) => ({ ...d }))
        if (holdLists) return new Promise((resolve) => heldLists.push(() => resolve({ devices: snapshot })))
        return { devices: snapshot }
      }
      if (op === 'create') {
        const d = { ...U1, udid: `CREATED-${++made}`, name: params.name }
        listed.push(d)
        return { device: d }
      }
      if (op === 'delete') {
        const i = listed.findIndex((d) => d.udid === params.udid)
        if (i < 0) throw Object.assign(new Error('no device'), { code: 'NOT_FOUND' })
        listed.splice(i, 1)
        return {}
      }
      return {}
    },
    onEvent: () => () => {},
    onRestart: () => () => {}
  }
  const wt = { id: 'w1', repoId: 'r', repoPath: '/x/a', path: '/x/a-b', branch: 'b', present: true }
  const logs = []
  const host = {
    checkedWorktree: async () => wt,
    isEnabled: () => true,
    repoSettings: (projectId) => (projectId in settings ? settings[projectId] : { projectDevice }),
    repos: (projectId) => {
      if (projectId === 'gone') throw Object.assign(new Error('no project'), { code: 'NOT_FOUND' })
      return [{ id: 'r', path: '/x/a', name: 'a' }]
    },
    busyWorktrees: () => busy,
    worktrees: () => [wt],
    emit: () => 1,
    emitAll: () => 0,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) }
  }
  const devices = createDevices(host, helper, owned)
  return { devices, owned, requests, listed, logs, hold: (on) => { holdLists = on }, release: () => heldLists.shift()() }
}

test('a list asked before an own-on, answered after it, does not drop the new device', async () => {
  const r = rig()
  r.hold(true)
  const before = r.devices.describe('p', 'w1') // its list is held: it was asked before the device was made
  await new Promise((res) => setImmediate(res))
  r.hold(false)
  const on = await r.devices.setOwn('p', 'w1', true)
  assert.equal(on.own, true)
  r.release() // the stale list, without CREATED-1
  await before
  assert.equal(r.owned.byUdid(on.udid)?.branch, 'b', 'the new record is kept')
  assert.equal((await r.devices.describe('p', 'w1')).own, true)
})

test('deleteOwn never deletes a project device: it forgets the record', async () => {
  const r = rig()
  r.owned.add({ udid: 'U1', projectId: 'p', repoId: 'r', branch: 'b', name: 'Trek – a – b' })
  await r.devices.deleteOwn(r.owned.byUdid('U1'))
  assert.ok(!r.requests.some((q) => q.op === 'delete'))
  assert.equal(r.owned.byUdid('U1'), undefined)
  assert.match(r.logs.join('\n'), /project device/)
  assert.equal(r.devices.isProjectDevice('p', 'U1'), true)
  assert.equal(r.devices.isProjectDevice('p', 'CREATED-1'), false)
})

test('deleteOwn: NOT_FOUND counts as gone', async () => {
  const r = rig()
  r.owned.add({ udid: 'GONE', projectId: 'p', repoId: 'r', branch: 'b', name: 'n' })
  await r.devices.deleteOwn(r.owned.byUdid('GONE'))
  assert.deepEqual(r.requests.filter((q) => q.op === 'delete').map((q) => q.udid), ['GONE'])
  assert.equal(r.owned.byUdid('GONE'), undefined)
})

test('withKey runs one call at a time per key, and a failure does not wedge it', async () => {
  const r = rig()
  const order = []
  let release
  const first = r.devices.withKey('p', 'r', 'b', () => new Promise((res) => { release = res }).then(() => order.push(1)))
  const second = r.devices.withKey('p', 'r', 'b', async () => { order.push(2); throw new Error('x') })
  const third = r.devices.withKey('p', 'r', 'b', async () => order.push(3))
  const other = r.devices.withKey('p', 'r', 'c', async () => order.push('other'))
  await other
  assert.deepEqual(order, ['other'])
  release()
  await first
  await assert.rejects(second, /x/)
  await third
  assert.deepEqual(order, ['other', 1, 2, 3])
})

test('setOwn on is CONFLICT busy while the worktree is held for a remove, move or promote', async () => {
  const r = rig({ busy: [{ projectId: 'p', worktree: { id: 'w1' }, reason: 'this worktree is busy: removing it' }] })
  await assert.rejects(r.devices.setOwn('p', 'w1', true), (err) => err.code === 'CONFLICT' && err.details?.reason === 'busy' && /removing it/.test(err.message))
  assert.ok(!r.requests.some((q) => q.op === 'create'))
})

test('a record carries its worktree id; setOwn off forgets the deleted device\'s state', async () => {
  const r = rig()
  const on = await r.devices.setOwn('p', 'w1', true)
  assert.equal(r.owned.byUdid(on.udid).worktreeId, 'w1')
  await r.devices.list()
  assert.equal(r.devices.state(on.udid), 'shutdown')
  await r.devices.setOwn('p', 'w1', false)
  assert.equal(r.devices.state(on.udid), undefined)
})

test('isProjectDevice looks at every project a record belongs to', async () => {
  const r = rig({ settings: { q: { projectDevice: 'Q1' } } })
  r.owned.add({ udid: 'X', projectId: 'q', repoId: 'r', branch: 'b', name: 'n' })
  r.owned.add({ udid: 'Y', projectId: 'gone', repoId: 'r', branch: 'b', name: 'n' })
  assert.equal(r.devices.isProjectDevice('p', 'Q1'), true, "q's project device, asked about from p")
  assert.equal(r.devices.isProjectDevice('p', 'U1'), true)
  assert.equal(r.devices.isProjectDevice('gone', 'Z'), false)
})
