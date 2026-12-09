import test from 'node:test'
import assert from 'node:assert/strict'
import { loadLabel, workerStateText, serverChoices, pickedServer, createTarget, rowServer, isWorkerRefusal, sessionReachable, workerCandidates, WORKER_REFUSAL_TEXT } from '../src/renderer/src/v2/workers.ts'
import { sameServerUrl } from '../src/shared/appServerRules.ts'
import { errorText } from '../src/renderer/src/v2/errors.ts'
import { mainTagText, workerCan } from '../src/shared/workerRows.ts'

const load = (runningAgents, loadavg1, cpus = 8) => ({ runningAgents, loadavg1, cpus })

test('loadLabel: agents and the 1-minute load; no load on Windows (null)', () => {
  assert.equal(loadLabel(load(3, 2.14)), '3 agents · load 2.1')
  assert.equal(loadLabel(load(1, 0)), '1 agent · load 0.0')
  assert.equal(loadLabel(load(0, null)), '0 agents')
  assert.equal(loadLabel(undefined), '')
})

test('workerStateText says each state in words', () => {
  assert.equal(workerStateText({ state: 'connected' }), 'Connected')
  assert.equal(workerStateText({ state: 'connecting' }), 'Connecting…')
  assert.equal(workerStateText({ state: 'offline', message: 'ECONNREFUSED' }), 'Offline: ECONNREFUSED')
  assert.equal(workerStateText({ state: 'needs-auth' }), 'Its token was refused: Re-attach')
  assert.equal(workerStateText({ state: 'incompatible', message: 'too old' }), 'Incompatible: too old')
  assert.equal(workerStateText(undefined), 'Connecting…')
})

const project = {
  workers: [
    { id: 'w1', url: 'ws://b/', name: 'Server B', accepting: true },
    { id: 'w2', url: 'ws://c/', name: 'Server C', accepting: false },
    { id: 'w3', url: 'ws://d/', name: 'Server D', accepting: true },
    { id: 'w4', url: 'ws://e/', name: 'Server E', accepting: true }
  ],
  workerStatus: {
    w1: { state: 'connected', load: load(0, 0.5) },
    w2: { state: 'connected', load: load(2, 1) },
    w3: { state: 'offline' },
    w4: { state: 'connected', load: load(0, 0), unmatchedRepoIds: ['r1'] }
  },
  homeLoad: load(1, 3.2)
}

test('serverChoices: none without workers; else Auto, home, then each worker with why it is off', () => {
  assert.deepEqual(serverChoices({}, 'r1', 'Home'), [])
  assert.deepEqual(serverChoices(project, 'r1', 'Home'), [
    { value: 'auto', label: 'Auto', detail: 'the least busy server', disabled: false },
    { value: 'home', label: 'Home', detail: '1 agent · load 3.2', disabled: false },
    { value: 'w1', label: 'Server B', detail: '0 agents · load 0.5', disabled: false },
    { value: 'w2', label: 'Server C', detail: '2 agents · load 1.0 · Auto skips it', disabled: false },
    { value: 'w3', label: 'Server D', detail: 'offline', disabled: true },
    { value: 'w4', label: 'Server E', detail: 'no clone of this repository', disabled: true }
  ])
})

test('pickedServer: the pick while it is still offered and enabled; else Auto', () => {
  const choices = serverChoices(project, 'r1', 'Home')
  assert.equal(pickedServer(choices, 'auto'), 'auto')
  assert.equal(pickedServer(choices, 'home'), 'home')
  assert.equal(pickedServer(choices, 'w1'), 'w1')
  assert.equal(pickedServer(choices, 'w2'), 'w2')
  assert.equal(pickedServer(choices, 'w3'), 'auto')
  assert.equal(pickedServer(choices, 'w4'), 'auto')
  assert.equal(pickedServer(choices, 'gone'), 'auto')
  assert.equal(pickedServer([], 'w1'), 'auto')
})

test('rowServer: the badge for a worker row, offline marked; null for home rows', () => {
  assert.equal(rowServer({ path: '/a', isMain: false }), null)
  assert.deepEqual(rowServer({ path: '/a', isMain: false, worker: { id: 'w1', name: 'Server B' } }), { name: 'Server B', offline: false, title: 'On worker server Server B' })
  assert.deepEqual(rowServer({ path: '/a', isMain: false, worker: { id: 'w1', name: 'Server B' }, workerOffline: true }), { name: 'Server B', offline: true, title: 'On worker server Server B, which is offline' })
})

test("a refusal with details.reason 'worker' reads as not available yet", () => {
  const err = Object.assign(new Error('stack.status is not available on worker servers yet'), { code: 'BAD_REQUEST', details: { reason: 'worker' } })
  assert.equal(isWorkerRefusal(err), true)
  assert.equal(isWorkerRefusal(Object.assign(new Error('x'), { code: 'BAD_REQUEST' })), false)
  assert.equal(errorText(err), WORKER_REFUSAL_TEXT)
  assert.equal(WORKER_REFUSAL_TEXT, 'Not available on worker servers yet')
})

test('sessionReachable: not exited, the window online and its worker not offline', () => {
  assert.equal(sessionReachable({ status: 'running' }, false), true)
  assert.equal(sessionReachable({ status: 'idle' }, false), true)
  assert.equal(sessionReachable({ status: 'exited' }, false), false)
  assert.equal(sessionReachable({ status: 'running' }, true), false)
  assert.equal(sessionReachable({ status: 'running', workerOffline: 'Server B' }, false), false)
  assert.equal(sessionReachable({ status: 'running', workerOffline: '' }, false), false)
  assert.equal(sessionReachable({ status: 'running', workerOffline: undefined }, false), true)
})

const link = (id, url, status = 'connected', capabilities = ['worker'], name = id) => ({ id, name, url, hasToken: true, status, message: '', capabilities })

test('workerCandidates: every app server but the window own, pickable when connected with the worker capability', () => {
  const servers = [
    link('home', 'ws://home:7070'),
    link('a', 'ws://a:7070'),
    link('b', 'ws://b:7070', 'offline'),
    link('c', 'ws://c:7070', null),
    link('d', 'ws://d:7070', 'connected', ['v2'])
  ]
  const got = workerCandidates(servers, 'home', { kind: 'add' })
  assert.deepEqual(
    got.map((c) => [c.id, c.disabled, c.reason]),
    [
      ['a', false, ''],
      ['b', true, 'not connected'],
      ['c', true, 'not connected'],
      ['d', true, 'too old to be a worker']
    ]
  )
  assert.equal(workerCandidates(null, 'home', { kind: 'add' }).length, 0)
})

test('workerCandidates: re-attach offers only the entry at the worker saved address', () => {
  const servers = [link('a', 'ws://a:7070/'), link('b', 'ws://b:7070'), link('x', 'ws://A:7070', 'offline')]
  const got = workerCandidates(servers, 'home', { kind: 'reattach', workerUrl: 'ws://a:7070' })
  assert.deepEqual(
    got.map((c) => [c.id, c.disabled, c.reason]),
    [
      ['a', false, ''],
      ['b', true, 'not at ws://a:7070'],
      ['x', true, 'not connected']
    ]
  )
})

test('sameServerUrl: compares normalised URLs; a bad URL matches nothing', () => {
  assert.equal(sameServerUrl('ws://a:7070', 'ws://a:7070/'), true)
  assert.equal(sameServerUrl('ws://A:7070', 'ws://a:7070'), true)
  assert.equal(sameServerUrl('ws://a:7070', 'ws://a:7071'), false)
  assert.equal(sameServerUrl('not a url', 'not a url'), false)
})

test('offlineWorkerIds: the ids of rows on an offline worker, rows without an id left out', async () => {
  const { offlineWorkerIds } = await import('../src/renderer/src/v2/workers.ts')
  const rows = [
    { path: '/home', repoId: 'r1', isMain: true },
    { path: '/far', repoId: 'r1', isMain: false, worker: { id: 'w1', name: 'B' }, workerOffline: true },
    { path: '/near', repoId: 'r1', isMain: false, worker: { id: 'w2', name: 'C' } },
    { path: '/lost', repoId: 'r1', isMain: false, worker: { id: 'w1', name: 'B' }, workerOffline: true }
  ]
  const ids = { '/home': 'h', '/far': 'f', '/near': 'n' }
  assert.deepEqual([...offlineWorkerIds(rows, (r) => ids[r.path])], ['f'])
  assert.equal(offlineWorkerIds([], () => 'x').size, 0)
})

test("shownStatus: an offline worker's session shows as idle (not running here now); others keep their status", async () => {
  const { shownStatus } = await import('../src/renderer/src/v2/workers.ts')
  for (const status of ['starting', 'working', 'attention', 'done', 'complete', 'idle']) {
    assert.equal(shownStatus({ status, workerOffline: 'Server B' }), 'idle', status)
    assert.equal(shownStatus({ status }), status, status)
  }
  assert.equal(shownStatus({ status: 'exited' }), 'exited')
  assert.equal(shownStatus(undefined), undefined)
})

test('canAttachWorkers: not in the web client (its one entry is the page\'s server); in the app, yes', async () => {
  const { canAttachWorkers } = await import('../src/renderer/src/v2/workers.ts')
  const { WEB_ENTRY_ID } = await import('../src/web/webApi.ts')
  assert.equal(canAttachWorkers(WEB_ENTRY_ID), false)
  assert.equal(canAttachWorkers('3f1c-uuid'), true)
  assert.equal(canAttachWorkers('local'), true)
})

test('serverChoices with requirements: non-matching servers are greyed with what they lack', () => {
  const project = {
    workers: [{ id: 'k1', url: 'ws://a/', name: 'Mac', accepting: true }, { id: 'k2', url: 'ws://b/', name: 'Box', accepting: true }],
    workerStatus: { k1: { state: 'connected', labels: { detected: ['macos', 'xcode:27.2'], custom: [] } }, k2: { state: 'connected', labels: { detected: ['linux'], custom: [] } } },
    homeLabels: { detected: ['linux'], custom: [] }
  }
  const choices = serverChoices(project, 'r', 'Home', ['xcode>=27'])
  assert.deepEqual(choices.map((c) => [c.value, c.disabled, c.detail]), [
    ['auto', false, 'a server with xcode>=27'],
    ['home', true, 'no xcode>=27'],
    ['k1', false, ''],
    ['k2', true, 'no xcode>=27']
  ])
  assert.equal(serverChoices(project, 'r', 'Home', ['gpu'])[0].disabled, true, 'Auto with nothing left is disabled')
})

test('autoBlockedReasons: greyed servers, then matching workers Auto skips (never empty when Auto is blocked)', async () => {
  const { autoBlockedReasons } = await import('../src/renderer/src/v2/workers.ts')
  const project = {
    workers: [{ id: 'k1', url: 'ws://a/', name: 'Mac', accepting: false }, { id: 'k2', url: 'ws://b/', name: 'Box', accepting: true }],
    workerStatus: { k1: { state: 'connected', labels: { detected: ['macos'], custom: [] } }, k2: { state: 'connected', labels: { detected: ['linux'], custom: [] } } },
    homeLabels: { detected: ['linux'], custom: [] }
  }
  const choices = serverChoices(project, 'r', 'Home', ['macos'])
  assert.equal(choices[0].disabled, true, 'Auto skips Mac, which is not accepting')
  assert.equal(pickedServer(choices, 'k1'), 'k1', 'Mac can still be picked by name')
  assert.deepEqual(autoBlockedReasons(choices, project.workers), [
    'Home: no macos',
    'Mac: not accepting new worktrees (pick it by name)',
    'Box: no macos'
  ])
})

test('serverChoices: home labels not loaded yet are unknown, not missing', () => {
  const c = serverChoices({}, 'r1', 'Home', ['xcode'])
  assert.equal(c[1].disabled, false)
  assert.equal(c[0].disabled, false)
  const known = serverChoices({ homeLabels: { detected: ['linux'], custom: [] } }, 'r1', 'Home', ['xcode'])
  assert.equal(known[1].disabled, true)
})

test('2c-2a: createTarget: what both Add Worktree paths send (a new branch and a pull request)', () => {
  const choices = [{ value: 'auto', label: 'Auto', detail: '', disabled: false }, { value: 'home', label: 'Home', detail: '', disabled: false }, { value: 'wk1', label: 'mac', detail: '', disabled: false }]
  assert.deepEqual(createTarget([], 'auto', []), {}, 'no workers, no labels: an older request')
  assert.deepEqual(createTarget(choices, 'wk1', []), { server: 'wk1' })
  assert.deepEqual(createTarget(choices, 'auto', ['macos']), { server: 'auto', requires: ['macos'] })
  assert.deepEqual(createTarget([], 'auto', ['macos']), { requires: ['macos'] })
})

test("2c-2b: the sidebar's tag: primary on home's main, 'main checkout · <name>' on a worker's", () => {
  assert.equal(mainTagText({ path: '/r', isMain: true }), 'primary')
  assert.equal(mainTagText({ path: '/b', isMain: true, worker: { id: 'w1', name: 'Server B' } }), 'main checkout · Server B')
  assert.equal(mainTagText({ path: '/b-x', isMain: false, worker: { id: 'w1', name: 'Server B' } }), null)
})

test('2c-2b: a worker row offers its stack panel and Promote only when its worker can', () => {
  const project = { workerStatus: { w1: { state: 'connected', capabilities: ['workerStacks', 'workerPromote'] }, w2: { state: 'connected' } } }
  assert.equal(workerCan(project, { id: 'w1' }, 'workerStacks'), true)
  assert.equal(workerCan(project, { id: 'w2' }, 'workerPromote'), false, 'an older worker: the item is disabled with "needs an update"')
  assert.equal(workerCan(project, undefined, 'workerStacks'), true, "home's rows always")
})
