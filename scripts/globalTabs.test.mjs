// scripts/globalTabs.test.mjs — which Global tabs the drawer shows (automations' run tabs show on the Automations page).
import test from 'node:test'
import assert from 'node:assert/strict'
import { cycleTabs, drawerFlags, drawerTabs, hasNormalTabs, isDrawerTab } from '../src/renderer/src/globalTabs.ts'

const auto = (id) => ({ kind: 'automation', automationId: id })
const t = (id, over = {}) => ({ id, worktreeId: '__global__', title: id, sessionId: id, status: 'idle', ...over })
const terminals = {
  g1: t('g1'),
  r1: t('r1', { context: auto('a1'), status: 'attention' }),
  g2: t('g2', { status: 'attention' }),
  r2: t('r2', { context: auto('a2') })
}
const order = ['g1', 'r1', 'g2', 'r2']

test('drawerTabs keeps the tab order, skips run tabs and ids without a meta', () => {
  assert.deepEqual(drawerTabs(order, terminals), ['g1', 'g2'])
  assert.deepEqual(drawerTabs([...order, 'gone'], terminals), ['g1', 'g2'])
})

test('hasNormalTabs ignores automation tabs (the auto-start of a first Global tab)', () => {
  assert.equal(hasNormalTabs(order, terminals), true)
  assert.equal(hasNormalTabs(['r1', 'r2'], terminals), false)
  assert.equal(hasNormalTabs([], terminals), false)
})

test('isDrawerTab: a known normal tab', () => {
  assert.equal(isDrawerTab('g1', terminals), true)
  assert.equal(isDrawerTab('r1', terminals), false)
  assert.equal(isDrawerTab('gone', terminals), false)
  assert.equal(isDrawerTab(undefined, terminals), false)
})

test('cycleTabs wraps; from outside the tabs, the first or last', () => {
  const ids = ['g1', 'g2']
  assert.equal(cycleTabs(ids, 'g1', 1), 'g2')
  assert.equal(cycleTabs(ids, 'g2', 1), 'g1')
  assert.equal(cycleTabs(ids, 'g1', -1), 'g2')
  assert.equal(cycleTabs(ids, 'r1', 1), 'g1')
  assert.equal(cycleTabs(ids, undefined, -1), 'g2')
  assert.equal(cycleTabs([], 'g1', 1), undefined)
})

test("drawerFlags: the normal tabs' count, attention and decisions; run tabs don't count", () => {
  const decisions = { r2: { terminalId: 'r2', question: 'q', requestedAt: 1 }, g1: { terminalId: 'g1', question: 'q', requestedAt: 1 } }
  assert.deepEqual(drawerFlags(order, terminals, decisions), { count: 2, attention: true, decisions: 1 })
  assert.deepEqual(drawerFlags(['r1', 'r2'], terminals, decisions), { count: 0, attention: false, decisions: 0 })
})
