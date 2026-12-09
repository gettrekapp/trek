// scripts/shellClient.test.mjs — shell terminals in the window: a shown plugin tab hides its row's session from
// what the window reports in view, and which plugin tab a row shows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionsInView } from '../src/renderer/src/v2/sessionSelect.ts'
import { collectPluginTabs, shownPluginTabId, splitPluginTabId, withPluginTab } from '../src/renderer/src/plugins/pluginTabIds.ts'

const base = {
  serverWindow: { serverEntryId: 'box', projectId: 'p1' },
  terminals: { s1: { worktreeId: 'w', status: 'idle' }, g1: { worktreeId: '__global__', status: 'idle' } },
  activeTerminal: { w: 's1', __global__: 'g1' },
  activeWorktreeId: 'w',
  globalPanelOpen: true,
  globalView: 'sessions',
  projectPage: null,
  automationChosen: null,
  project: { automations: [] }
}

test("sessionsInView: a plugin tab shown over a row hides that row's session", () => {
  assert.deepEqual(sessionsInView(base), ['s1', 'g1'], 'no pluginTab field: as before')
  assert.deepEqual(sessionsInView({ ...base, pluginTab: {} }), ['s1', 'g1'])
  assert.deepEqual(sessionsInView({ ...base, pluginTab: { w: 'shell:t1' } }), ['g1'])
  assert.deepEqual(sessionsInView({ ...base, pluginTab: { __global__: 'shell:t2' } }), ['s1'])
  assert.deepEqual(sessionsInView({ ...base, pluginTab: { w: 'shell:t1', __global__: 'shell:t2' } }), [])
  assert.deepEqual(sessionsInView({ ...base, pluginTab: { other: 'shell:t3' } }), ['s1', 'g1'], "another row's plugin tab changes nothing")
})

test('shownPluginTabId: the chosen tab while it still exists, else none', () => {
  const tabs = [{ id: 'shell:a' }, { id: 'shell:b' }]
  assert.equal(shownPluginTabId(tabs, 'shell:b'), 'shell:b')
  assert.equal(shownPluginTabId(tabs, 'shell:gone'), null, 'a closed tab falls back to the session tab')
  assert.equal(shownPluginTabId(tabs, undefined), null)
  assert.equal(shownPluginTabId([], 'shell:a'), null)
})

test("collectPluginTabs: each plugin's tabs in order, ids namespaced; a failing tabs() is logged and skipped", () => {
  const logged = []
  const log = (message, err) => logged.push([message, err])
  const source = (id, tabs) => ({ plugin: { manifest: { id }, slots: { sessionTabs: { tabs } } }, host: { id } })
  const asked = []
  const sources = [
    source('shell', (host, place) => {
      asked.push([host.id, place])
      return [{ key: 'a', title: 'A' }, { key: 'b', title: 'B', exited: true }]
    }),
    source('broken', () => {
      throw new Error('boom')
    }),
    source('odd', () => 'not a list'),
    { plugin: { manifest: { id: 'none' }, slots: {} }, host: { id: 'none' } },
    source('more', () => [{ key: 'c', title: 'C' }])
  ]
  const tabs = collectPluginTabs(sources, 'wt1', log)
  assert.deepEqual(tabs.map((t) => t.id), ['shell:a', 'shell:b', 'more:c'])
  assert.equal(tabs[1].tab.exited, true)
  assert.equal(tabs[0].source, sources[0])
  assert.deepEqual(asked, [['shell', 'wt1']])
  assert.deepEqual(logged.map(([m]) => m), ['[plugin broken] its tabs failed', '[plugin odd] its tabs are not a list'])
  assert.equal(logged[0][1].message, 'boom')
  collectPluginTabs(sources, null, log)
  assert.deepEqual(asked[1], ['shell', null], 'the Global panel asks with null')
})

test('withPluginTab: sets or clears one row, the same object when nothing changes', () => {
  const none = {}
  assert.equal(withPluginTab(none, 'w', null), none, 'clearing a row with none: unchanged (setActiveTerminal keeps the object)')
  const one = withPluginTab(none, 'w', 'shell:a')
  assert.deepEqual(one, { w: 'shell:a' })
  assert.equal(withPluginTab(one, 'w', 'shell:a'), one)
  const two = withPluginTab(one, '__global__', 'shell:g')
  assert.deepEqual(two, { w: 'shell:a', __global__: 'shell:g' })
  assert.deepEqual(withPluginTab(two, 'w', null), { __global__: 'shell:g' }, "a session tab chosen in one row leaves the other's")
  assert.deepEqual(withPluginTab(two, 'w', 'shell:b'), { w: 'shell:b', __global__: 'shell:g' })
  assert.deepEqual(none, {}, 'never mutated')
})

test('splitPluginTabId: the plugin id up to the first colon, the key after it', () => {
  assert.deepEqual(splitPluginTabId('shell:t1'), { pluginId: 'shell', key: 't1' })
  assert.deepEqual(splitPluginTabId('shell:a:b'), { pluginId: 'shell', key: 'a:b' })
  assert.equal(splitPluginTabId('shell'), null)
  assert.equal(splitPluginTabId(':t1'), null)
  assert.equal(splitPluginTabId('shell:'), null)
})
