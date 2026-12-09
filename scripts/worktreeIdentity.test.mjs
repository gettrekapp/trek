// scripts/worktreeIdentity.test.mjs — same-path follow-up: rows by worktree id; order keys in both forms
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseOrderKey, withoutWorktreeOrder, worktreeIdOrderKey, worktreeOrderKey } from '../src/shared/model/keys.ts'

test('order keys: the id form, the legacy path form, and parsing either', () => {
  assert.equal(worktreeIdOrderKey('r1', 'w9'), 'r1 id:w9')
  assert.equal(worktreeOrderKey('r1', '/a b/c'), 'r1 /a b/c')
  assert.deepEqual(parseOrderKey('r1 id:w9'), { repoId: 'r1', worktreeId: 'w9' })
  assert.deepEqual(parseOrderKey('r1 /a b/c'), { repoId: 'r1', path: '/a b/c' })
  assert.deepEqual(parseOrderKey('r1 C:\\src\\app'), { repoId: 'r1', path: 'C:\\src\\app' })
  assert.equal(parseOrderKey('nospace'), null)
  assert.equal(parseOrderKey(' leading'), null)
})

test('withoutWorktreeOrder drops both forms of the worktree, and nothing else', () => {
  const order = ['r1 id:w9', 'r1 /r/feat', 'r1 id:w2', 'r2 /r/feat', 'r1 /r/other']
  assert.deepEqual(withoutWorktreeOrder(order, 'r1', { id: 'w9', path: '/r/feat' }), ['r1 id:w2', 'r2 /r/feat', 'r1 /r/other'])
  assert.deepEqual(withoutWorktreeOrder([], 'r1', { id: 'w9', path: '/r/feat' }), [])
})
