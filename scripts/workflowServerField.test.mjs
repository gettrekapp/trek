// 2c-1: Create worktree's Server select and when its fields show
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorktreeServerOptions, showServerFields } from '../src/renderer/src/v2/workflowServerField.ts'

const project = {
  workers: [{ id: 'wk1', url: 'ws://m/', name: 'mac-mini', accepting: true }, { id: 'wk2', url: 'ws://p/', name: 'pc', accepting: true }],
  workerStatus: { wk1: { state: 'connected' }, wk2: { state: 'offline' } }
}

test('Server options: Home, Auto, then the workers by name, offline ones marked; a saved id no longer listed is kept', () => {
  assert.deepEqual(createWorktreeServerOptions(project, ''), [
    { value: '', label: 'Home' }, { value: 'auto', label: 'Auto' },
    { value: 'wk1', label: 'mac-mini' }, { value: 'wk2', label: 'pc (offline)' }
  ])
  assert.deepEqual(createWorktreeServerOptions({}, 'gone1').at(-1), { value: 'gone1', label: 'gone1 (not in this project)' })
  assert.equal(createWorktreeServerOptions(project, 'home')[0].value, '', 'home saved as home reads as Home')
})

test('the fields show on a 2c-1 home with workers, or when either is set; Needs labels needs serverLabels too', () => {
  const on = { workerWorkflows: true, serverLabels: true }
  assert.deepEqual(showServerFields(on, project, {}), { server: true, requires: true })
  assert.deepEqual(showServerFields(on, {}, {}), { server: false, requires: false })
  assert.deepEqual(showServerFields(on, {}, { requires: ['xcode'] }), { server: true, requires: true })
  assert.deepEqual(showServerFields({ workerWorkflows: false, serverLabels: true }, project, { server: 'wk1' }), { server: false, requires: false })
  assert.deepEqual(showServerFields({ workerWorkflows: true, serverLabels: false }, project, {}), { server: true, requires: false })
})
