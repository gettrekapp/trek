// scripts/worktreeStatus.test.mjs — the sidebar dot's status across a worktree's sessions (worktreeStatus.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { worktreeStatus } from '../src/renderer/src/worktreeStatus.ts'

const t = (status, more = {}) => ({ status, ...more })

test('worktreeStatus: the most pressing status; complete ones never pull it; none for no sessions', () => {
  assert.equal(worktreeStatus({}, undefined), null)
  assert.equal(worktreeStatus({}, []), null)
  assert.equal(worktreeStatus({ a: t('idle'), b: t('working') }, ['a', 'b']), 'working')
  assert.equal(worktreeStatus({ a: t('done'), b: t('attention') }, ['a', 'b']), 'attention')
  assert.equal(worktreeStatus({ a: t('complete'), b: t('idle') }, ['a', 'b']), null)
  assert.equal(worktreeStatus({ a: t('complete') }, ['a']), 'complete')
})

test("worktreeStatus: an offline worker's working session counts as idle", () => {
  const terminals = { w: t('working', { workerOffline: 'Server B' }), h: t('idle') }
  assert.equal(worktreeStatus(terminals, ['w', 'h']), null, 'idle: the row shows its idle dot')
  assert.equal(worktreeStatus({ w: t('attention', { workerOffline: 'Server B' }) }, ['w']), null)
  assert.equal(worktreeStatus({ w: t('working') }, ['w']), 'working', 'connected: as it is')
})
