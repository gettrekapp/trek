// scripts/campsiteCampers.test.mjs — the camp leaves automations' run tabs out of the window's sessions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { campers } from '../plugins/campsite/shared/campers.ts'

const s = (terminalId, automation = false) => ({ terminalId, label: terminalId, provider: 'claude', status: 'idle', decision: false, worktreeId: null, worktreeName: null, branch: null, automation })

test('campers: run tabs left out; the same array for the same host list', () => {
  const list = [s('a'), s('run', true), s('b')]
  const kept = campers(list)
  assert.deepEqual(kept.map((x) => x.terminalId), ['a', 'b'])
  assert.equal(campers(list), kept, 'cached: useSyncExternalStore sees no change')
  const none = [s('a')]
  assert.equal(campers(none), none, 'nothing left out: the host list itself')
})
