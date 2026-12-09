// scripts/pluginTerminals.test.mjs — plugins' terminals and tabs in a server window (shell terminals), the pure
// parts: terminals.ts's plugin entries (registry and sync step; terminals.ts itself loads xterm and the store,
// which node can't), the stale-choice grace, ⌘{ / ⌘} over a row's tabs, and the rows ⌘W reads.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pluginLinkStep, pluginTerminalRegistry } from '../src/renderer/src/v2/pluginTerminals.ts'
import {
  cycleRowTabs,
  forgetRowPluginTabs,
  PLUGIN_TAB_GRACE_MS,
  rowPluginTabs,
  setRowPluginTabs,
  staleChoice
} from '../src/renderer/src/plugins/pluginTabIds.ts'

const link = (more = {}) => ({ streamChanged: false, ptyId: null, spent: null, failed: null, ...more })

test('plugin link: attaches the wanted pty, leaves an attached or spent one alone, detaches for none', () => {
  assert.deepEqual(pluginLinkStep(link(), 'p1', 0), { resetStream: false, clearFailed: false, detach: false, attach: 'p1' })
  assert.deepEqual(pluginLinkStep(link({ ptyId: 'p1' }), 'p1', 0), { resetStream: false, clearFailed: false, detach: false, attach: null })
  assert.deepEqual(pluginLinkStep(link({ spent: 'p1' }), 'p1', 0).attach, null, 'an exited pty is not tried again')
  assert.deepEqual(pluginLinkStep(link({ ptyId: 'p1' }), 'p2', 0), { resetStream: false, clearFailed: false, detach: true, attach: 'p2' })
  assert.deepEqual(pluginLinkStep(link({ ptyId: 'p1' }), null, 0), { resetStream: false, clearFailed: false, detach: true, attach: null })
  assert.deepEqual(pluginLinkStep(link(), null, 0), { resetStream: false, clearFailed: false, detach: false, attach: null })
})

test('plugin link: a stream change forgets the old pty (nothing to detach) and attaches it again on the new stream', () => {
  const step = pluginLinkStep(link({ streamChanged: true, ptyId: 'p1', spent: 'p0', failed: { ptyId: 'p1', attempts: 2, retryAt: 99 } }), 'p1', 0)
  assert.deepEqual(step, { resetStream: true, clearFailed: false, detach: false, attach: 'p1' })
})

test("plugin link: a failed attach waits for its back-off; another pty's failure holds nothing back", () => {
  const failed = { ptyId: 'p1', attempts: 1, retryAt: 1000 }
  assert.equal(pluginLinkStep(link({ failed }), 'p1', 500).attach, null)
  assert.equal(pluginLinkStep(link({ failed }), 'p1', 1000).attach, 'p1')
  assert.deepEqual(pluginLinkStep(link({ failed }), 'p2', 500), { resetStream: false, clearFailed: true, detach: false, attach: 'p2' })
})

test('plugin registry: drop before any attach is safe; clear forgets all and tells mounted panes to ask again', () => {
  const reg = pluginTerminalRegistry()
  assert.equal(reg.delete('plugin:shell:a'), false, 'dropped before it was ever shown: nothing to do')
  reg.set('plugin:shell:a', { ptyId: 'p1', element: null })
  reg.set('plugin:shell:b', { ptyId: null, element: null })
  assert.deepEqual(reg.ids(), ['plugin:shell:a', 'plugin:shell:b'])
  assert.equal(reg.has('plugin:shell:a'), true)
  let told = 0
  const off = reg.subscribe(() => told++)
  const before = reg.generation()
  reg.clear()
  assert.deepEqual(reg.ids(), [], 'no stale pty is attached on the next stream')
  assert.equal(reg.get('plugin:shell:a'), undefined)
  assert.equal(told, 1)
  assert.equal(reg.generation(), before + 1)
  off()
  reg.clear()
  assert.equal(told, 1, 'unsubscribed')
  assert.equal(reg.delete('plugin:shell:a'), false, 'a pane unmounting after the clear: still safe')
})

test('stale choice: cleared once missing from a trusted list for the whole grace; kept while paused or listed', () => {
  const base = { chosen: 'shell:a', listed: false, paused: false, missingSince: null, now: 1000 }
  const first = staleChoice(base)
  assert.deepEqual(first, { missingSince: 1000, clear: false, recheckInMs: PLUGIN_TAB_GRACE_MS }, 'just opened, not listed yet')
  assert.deepEqual(staleChoice({ ...base, missingSince: 1000, now: 1500 }), { missingSince: 1000, clear: false, recheckInMs: PLUGIN_TAB_GRACE_MS - 500 })
  assert.deepEqual(staleChoice({ ...base, missingSince: 1000, now: 1000 + PLUGIN_TAB_GRACE_MS }), { missingSince: null, clear: true, recheckInMs: null })
  assert.deepEqual(staleChoice({ ...base, listed: true, missingSince: 1000, now: 9999 }), { missingSince: null, clear: false, recheckInMs: null }, 'it came')
  assert.deepEqual(staleChoice({ ...base, paused: true, missingSince: 1000, now: 9999 }), { missingSince: null, clear: false, recheckInMs: null }, 'offline or not mapped: the choice stays')
  assert.deepEqual(staleChoice({ ...base, paused: false, missingSince: null, now: 9999 }).clear, false, 'after a pause the grace starts over')
  assert.deepEqual(staleChoice({ ...base, chosen: undefined }), { missingSince: null, clear: false, recheckInMs: null })
})

test('⌘{ / ⌘}: the session tabs, then the plugin tabs, wrapping', () => {
  const s = ['s1', 's2']
  const p = ['shell:a', 'shell:b']
  assert.deepEqual(cycleRowTabs(s, p, 's2', null, 1), { plugin: 'shell:a' })
  assert.deepEqual(cycleRowTabs(s, p, 's2', 'shell:a', 1), { plugin: 'shell:b' }, 'the shown plugin tab is the current one')
  assert.deepEqual(cycleRowTabs(s, p, 's2', 'shell:b', 1), { session: 's1' })
  assert.deepEqual(cycleRowTabs(s, p, 's1', null, -1), { plugin: 'shell:b' })
  assert.deepEqual(cycleRowTabs(s, p, 's1', 'shell:a', -1), { session: 's2' })
  assert.deepEqual(cycleRowTabs(s, [], 's2', null, 1), { session: 's1' }, 'no plugin tabs: as before')
  assert.deepEqual(cycleRowTabs([], p, undefined, null, 1), { plugin: 'shell:a' })
  assert.deepEqual(cycleRowTabs(s, p, 'gone', null, -1), { plugin: 'shell:b' }, 'nothing current: the last')
  assert.deepEqual(cycleRowTabs(s, p, 's1', 'shell:gone', 1), { session: 's1' }, 'a shown id no longer listed: the first')
  assert.equal(cycleRowTabs([], [], undefined, null, 1), null)
})

test('rows: what a mounted row shows, none once it unmounts', () => {
  assert.deepEqual(rowPluginTabs('w1'), { ids: [], shown: null })
  setRowPluginTabs('w1', ['shell:a'], 'shell:a')
  assert.deepEqual(rowPluginTabs('w1'), { ids: ['shell:a'], shown: 'shell:a' })
  forgetRowPluginTabs('w1')
  assert.deepEqual(rowPluginTabs('w1'), { ids: [], shown: null })
})
