// scripts/pluginMenuItems.test.mjs — the plugins' entries in a worktree's menus (learn plugin): each
// plugin's items in plugin order, tagged with its id; one whose items() throws is left out, warned
// about once; malformed items are dropped; no worktree, no items.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { menuItems, subscribeAll, WORKTREE_MENU } from '../src/renderer/src/plugins/slots.ts'

const wt = { id: 'w1', repoId: 'r1', path: '/wt', branch: 'b', isMain: false, missing: false }
const source = (id, slot) => ({ plugin: { manifest: { id }, slots: { worktreeMenu: slot } }, host: { id, onReposChanged: () => () => {} } })

test('items from each plugin, tagged with its id; a throwing items() is left out', () => {
  const ran = []
  const logs = []
  const out = menuItems([
    source('learn', { items: (host, w) => [{ label: `Learn From ${w.branch}`, title: 't', run: () => ran.push(host.id) }], subscribe: () => () => {} }),
    source('bad', { items: () => { throw new Error('x') }, subscribe: () => () => {} }),
    source('none', undefined)
  ], wt, (...a) => logs.push(a))
  assert.deepEqual(out.map((i) => [i.pluginId, i.label, i.title, i.disabled]), [['learn', 'Learn From b', 't', false]])
  out[0].run()
  assert.deepEqual(ran, ['learn'])
  assert.equal(logs.length, 1)
  // warned once only
  menuItems([source('bad', { items: () => { throw new Error('x') }, subscribe: () => () => {} })], wt, (...a) => logs.push(a))
  assert.equal(logs.length, 1)
  assert.deepEqual(menuItems([source('learn', { items: () => [{ label: 'x', run() {} }], subscribe: () => () => {} })], undefined), [])
})

test('malformed items are dropped; disabled is a boolean', () => {
  const out = menuItems([
    source('p', {
      items: () => [null, { label: 3, run() {} }, { label: 'no run' }, { label: 'ok', disabled: 'yes', run() {} }, { label: 'off', disabled: true, run() {} }],
      subscribe: () => () => {}
    }),
    source('q', { items: () => 'nope', subscribe: () => () => {} })
  ], wt, () => {})
  assert.deepEqual(out.map((i) => [i.label, i.disabled, 'title' in i]), [['ok', false, false], ['off', true, false]])
})

test('WORKTREE_MENU subscribes through subscribeAll to the menu slot', () => {
  let subscribed = 0
  let unsubscribed = 0
  const s = source('p', { items: () => [], subscribe: () => { subscribed++; return () => unsubscribed++ } })
  assert.equal(WORKTREE_MENU.has(s.plugin), true)
  assert.equal(WORKTREE_MENU.has(source('n', undefined).plugin), false)
  const off = subscribeAll([s, source('n', undefined)], () => {}, () => {}, WORKTREE_MENU)
  assert.equal(subscribed, 1)
  off()
  assert.equal(unsubscribed, 1)
})
