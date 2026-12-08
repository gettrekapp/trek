import test from 'node:test'
import assert from 'node:assert/strict'
import { loadLabel, workerStateText, serverChoices, pickedServer, rowServer, isWorkerRefusal, sessionReachable, WORKER_REFUSAL_TEXT } from '../src/renderer/src/v2/workers.ts'
import { errorText } from '../src/renderer/src/v2/errors.ts'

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
