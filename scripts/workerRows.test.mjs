// scripts/workerRows.test.mjs — 2c-2b: which server a row is on, the main checkout per server, its tag, a worker's capabilities
import test from 'node:test'
import assert from 'node:assert/strict'
import { WORKER_CLIENT_CAPS, isMainOn, mainCheckoutOf, mainTagText, serverIdOf, workerCan } from '../src/shared/workerRows.ts'

const MAC = { id: 'wk1', name: 'mac-mini' }
const homeMain = { id: 'hm', isMain: true }
const homeRow = { id: 'h1', isMain: false }
const macMain = { id: 'km', isMain: true, server: MAC }
const macRow = { id: 'k1', isMain: false, server: MAC }
// The desktop's GitWorktreeInfo names the worker `worker`, not `server`
const infoMacMain = { path: '/k', isMain: true, worker: MAC }

test('serverIdOf: home for home rows; the worker id from server or worker', () => {
  assert.equal(serverIdOf(homeRow), 'home')
  assert.equal(serverIdOf(macRow), 'wk1')
  assert.equal(serverIdOf(infoMacMain), 'wk1')
})

test("isMainOn: home's main by default; a worker's main only for its server", () => {
  assert.equal(isMainOn(homeMain), true)
  assert.equal(isMainOn(macMain), false)
  assert.equal(isMainOn(infoMacMain), false)
  assert.equal(isMainOn(macMain, 'wk1'), true)
  assert.equal(isMainOn(homeMain, 'wk1'), false)
  assert.equal(isMainOn(homeRow), false)
})

test('mainCheckoutOf: picks the server\'s main whatever the order; none is undefined', () => {
  const rows = [macMain, macRow, homeRow, homeMain]
  assert.equal(mainCheckoutOf(rows), homeMain)
  assert.equal(mainCheckoutOf(rows, 'home'), homeMain)
  assert.equal(mainCheckoutOf(rows, 'wk1'), macMain)
  assert.equal(mainCheckoutOf(rows, 'wk2'), undefined)
  // No workers: unchanged from rows.find((w) => w.isMain)
  assert.equal(mainCheckoutOf([homeRow, homeMain]), homeMain)
})

test("mainTagText: primary for home's main, 'main checkout · <name>' for a worker's, null otherwise", () => {
  assert.equal(mainTagText(homeMain), 'primary')
  assert.equal(mainTagText(macMain), 'main checkout · mac-mini')
  assert.equal(mainTagText(infoMacMain), 'main checkout · mac-mini')
  assert.equal(mainTagText(macRow), null)
  assert.equal(mainTagText(homeRow), null)
})

test('workerCan: home rows always; a worker row only with the capability in its status', () => {
  const project = { workerStatus: { wk1: { state: 'connected', capabilities: ['workerStacks'] }, wk2: { state: 'connected' } } }
  assert.deepEqual(WORKER_CLIENT_CAPS, ['workerStacks', 'workerPromote'])
  assert.equal(workerCan(project, undefined, 'workerPromote'), true)
  assert.equal(workerCan(project, MAC, 'workerStacks'), true)
  assert.equal(workerCan(project, MAC, 'workerPromote'), false)
  assert.equal(workerCan(project, { id: 'wk2' }, 'workerStacks'), false, 'an older worker: no capabilities')
  assert.equal(workerCan(null, MAC, 'workerStacks'), false)
})
