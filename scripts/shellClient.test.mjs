// scripts/shellClient.test.mjs — shell terminals in the window: a shown plugin tab hides its row's session from
// what the window reports in view, and which plugin tab a row shows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionsInView } from '../src/renderer/src/v2/sessionSelect.ts'
import {
  collectPluginTabs,
  pluginTabIdsFromKey,
  pluginTabIdsKey,
  shownPluginTabId,
  splitPluginTabId,
  withPluginTab,
  withPluginTabClosed
} from '../src/renderer/src/plugins/pluginTabIds.ts'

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

// The shell plugin's client store (plugins/shell/client/store.ts) against a fake host
import { createShellClientStore } from '../plugins/shell/client/store.ts'

function fakeClientHost(lists, overrides = {}) {
  const listeners = { changed: [], plugin: [] }
  const requests = []
  return {
    projectId: 'p',
    requests,
    request: async (method, params) => {
      requests.push([method, params])
      if (overrides[method]) return overrides[method](params)
      if (method === 'list') return { terminals: lists.shift() ?? [] }
      if (method === 'open') return { id: 'new', projectId: 'p', worktreeId: params.worktreeId, title: 'Terminal', status: 'running', ptyId: 'pty9', createdAt: 1 }
      return null
    },
    onEvent: (event, l) => {
      assert.equal(event, 'changed')
      listeners.changed.push(l)
      return () => {}
    },
    onChanged: (l) => {
      listeners.plugin.push(l)
      return () => {}
    },
    fire: () => listeners.changed.forEach((l) => l({ projectId: 'p' })),
    reconnect: () => listeners.plugin.forEach((l) => l()),
    showError: async () => {}
  }
}
const term = (id, worktreeId, more = {}) => ({ id, projectId: 'p', worktreeId, title: id, status: 'running', ptyId: `pty-${id}`, createdAt: 1, ...more })

test('the client store lists by place, reloads on shell.changed, opens with the project id', async () => {
  const host = fakeClientHost([[term('a', 'w'), term('b', null)], [term('a', 'w')]])
  const store = createShellClientStore(host)
  let notified = 0
  store.subscribe(() => notified++)
  await store.ready()
  assert.deepEqual(host.requests[0], ['list', { projectId: 'p' }])
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a'])
  assert.deepEqual(store.tabs(null).map((t) => t.key), ['b'])
  host.fire()
  await store.ready()
  assert.deepEqual(store.tabs(null), [])
  assert.ok(notified >= 2)
  assert.equal(await store.open('w'), 'new')
  assert.deepEqual(host.requests.find(([m]) => m === 'open'), ['open', { projectId: 'p', worktreeId: 'w' }])
  assert.equal(store.get('new').ptyId, 'pty9', 'the opened terminal is known before the next list')
})

test('tabs: same array until something changes; exited ones are marked', async () => {
  const host = fakeClientHost([[term('a', 'w', { status: 'exited', exitCode: 1, ptyId: undefined })]])
  const store = createShellClientStore(host)
  await store.ready()
  const first = store.tabs('w')
  assert.equal(store.tabs('w'), first)
  assert.deepEqual(first, [{ key: 'a', title: 'a', glyph: '>_', exited: true }])
})

const coded = (code, message) => Object.assign(new Error(message), { code })

test('the client store reloads when the plugin may have changed (a reconnect); a failed list keeps the last tabs, the plugin off clears them', async () => {
  let failure = null
  const host = fakeClientHost([])
  const lists = [[term('a', 'w')], [term('a', 'w'), term('c', 'w')]]
  host.request = async (method, params) => {
    host.requests.push([method, params])
    if (failure) throw failure
    return { terminals: lists.shift() ?? [] }
  }
  const store = createShellClientStore(host)
  await store.ready()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a'])
  host.reconnect()
  await store.ready()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a', 'c'])
  failure = coded('NOT_CONNECTED', 'offline')
  host.fire()
  await store.ready()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a', 'c'], 'offline or a timeout: the last known list stays')
  failure = new Error('no code at all')
  host.fire()
  await store.ready()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a', 'c'])
  failure = coded('BAD_REQUEST', 'Terminals are turned off in this project')
  host.fire()
  await store.ready()
  assert.deepEqual(store.tabs('w'), [], 'the plugin off: no tabs')
  assert.equal(store.get('a'), undefined)
})

test('watched again after nobody was (the plugin off in the project and back on), the store reloads; not on every subscribe', async () => {
  const host = fakeClientHost([[term('a', 'w')], [term('a', 'w', { status: 'stopped', ptyId: undefined })]])
  const store = createShellClientStore(host)
  const off1 = store.subscribe(() => {})
  const off2 = store.subscribe(() => {})
  await store.ready()
  assert.equal(host.requests.length, 1, 'the first subscribers ride the first list')
  off1()
  const off3 = store.subscribe(() => {})
  await store.ready()
  assert.equal(host.requests.length, 1, 'still watched: no reload')
  off2()
  off3()
  assert.equal(store.get('a').status, 'running')
  store.subscribe(() => {})
  await store.ready()
  assert.equal(host.requests.length, 2)
  assert.equal(store.get('a').status, 'stopped', 'the stale record is replaced')
})

/** A host whose requests wait until the test resolves them, in any order */
function manualHost() {
  const host = fakeClientHost([])
  const calls = []
  host.request = (method, params) => {
    host.requests.push([method, params])
    return new Promise((resolve, reject) => calls.push({ method, params, resolve, reject }))
  }
  return { host, calls }
}
const tick = () => new Promise((r) => setImmediate(r))

test('latest list wins: an older reload answering after a newer one is dropped', async () => {
  const { host, calls } = manualHost()
  const store = createShellClientStore(host)
  host.fire()
  assert.equal(calls.length, 2)
  calls[1].resolve({ terminals: [term('new', 'w')] })
  await tick()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['new'])
  calls[0].resolve({ terminals: [term('old', 'w')] })
  await tick()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['new'], 'the older answer came last and changed nothing')
})

test('a local change beats an older reload still on its way', async () => {
  const { host, calls } = manualHost()
  const store = createShellClientStore(host)
  calls[0].resolve({ terminals: [term('a', 'w'), term('b', 'w')] })
  await tick()
  host.fire()
  assert.equal(calls[1].method, 'list')
  const closing = store.close('b')
  assert.equal(calls[2].method, 'close')
  calls[2].resolve(null)
  await closing
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a'])
  calls[1].resolve({ terminals: [term('a', 'w'), term('b', 'w')] })
  await tick()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a'], 'the list asked before the close does not bring b back')

  host.fire()
  const opening = store.open('w')
  calls[4].resolve({ id: 'n', projectId: 'p', worktreeId: 'w', title: 'Terminal', status: 'running', ptyId: 'pty-n', createdAt: 2 })
  await opening
  calls[3].resolve({ terminals: [term('a', 'w')] })
  await tick()
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['a', 'n'], 'nor drops a terminal opened after it was asked')
})

test("another project's shell.changed is ignored", async () => {
  const listeners = []
  const host = { ...fakeClientHost([[term('a', 'w')]]), onEvent: (_event, l) => (listeners.push(l), () => {}) }
  const store = createShellClientStore(host)
  await store.ready()
  const before = host.requests.length
  listeners.forEach((l) => l({ projectId: 'other' }))
  await store.ready()
  assert.equal(host.requests.length, before, 'no reload')
  listeners.forEach((l) => l({ projectId: 'p' }))
  await store.ready()
  assert.equal(host.requests.length, before + 1)
})

test('start, rename and close send the project id and update the list at once', async () => {
  const host = fakeClientHost([[term('a', 'w', { status: 'stopped', ptyId: undefined }), term('b', 'w')]], {
    start: (p) => term(p.id, 'w', { ptyId: 'fresh' }),
    rename: (p) => term(p.id, 'w', { title: p.title }),
    close: () => ({ ok: true })
  })
  const store = createShellClientStore(host)
  await store.ready()
  const before = store.tabs('w')
  await store.start('a')
  assert.deepEqual(host.requests.at(-1), ['start', { projectId: 'p', id: 'a' }], 'no size: the attach sizes it')
  assert.equal(store.get('a').status, 'running')
  assert.equal(store.get('a').ptyId, 'fresh')
  assert.notEqual(store.tabs('w'), before, 'a new array after a change')
  assert.equal(await store.start('a', { cols: 80, rows: 24 }), undefined)
  assert.deepEqual(host.requests.at(-1), ['start', { projectId: 'p', id: 'a', cols: 80, rows: 24 }])
  await store.rename('b', 'build')
  assert.deepEqual(host.requests.at(-1), ['rename', { projectId: 'p', id: 'b', title: 'build' }])
  assert.deepEqual(store.tabs('w').map((t) => t.title), ['a', 'build'])
  await store.close('a')
  assert.deepEqual(host.requests.at(-1), ['close', { projectId: 'p', id: 'a' }])
  assert.deepEqual(store.tabs('w').map((t) => t.key), ['b'])
})

test("an automatic start sends auto and resolves the server's reason; the list keeps no reason", async () => {
  const host = fakeClientHost([[term('a', 'w', { status: 'stopped', ptyId: undefined })]], {
    start: (p) => ({ ...term(p.id, 'w', { status: 'stopped', ptyId: undefined }), reason: 'unloaded' })
  })
  const store = createShellClientStore(host)
  await store.ready()
  assert.equal(await store.start('a', { auto: true }), 'unloaded')
  assert.deepEqual(host.requests.at(-1), ['start', { projectId: 'p', id: 'a', auto: true }])
  assert.equal(store.get('a').status, 'stopped')
  assert.equal('reason' in store.get('a'), false)
})

test('a rejected start leaves the terminal as it was and rejects', async () => {
  const host = fakeClientHost([[term('a', 'w', { status: 'stopped', ptyId: undefined })]], {
    start: () => {
      throw new Error('spawn /bin/nope ENOENT')
    }
  })
  const store = createShellClientStore(host)
  await store.ready()
  await assert.rejects(store.start('a'), /ENOENT/)
  assert.equal(store.get('a').status, 'stopped')
})

test('withPluginTabClosed: clears the row only when it showed the closed tab', () => {
  const map = { w: 'shell:a', __global__: 'shell:g' }
  assert.deepEqual(withPluginTabClosed(map, 'w', 'shell:a'), { __global__: 'shell:g' }, 'the shown tab closed: the session shows at once')
  assert.equal(withPluginTabClosed(map, 'w', 'shell:b'), map, 'another tab closed: the choice stays, same object')
  assert.equal(withPluginTabClosed(map, 'x', 'shell:a'), map, 'a row with no choice: unchanged')
  assert.equal(withPluginTabClosed({}, 'w', 'shell:a').w, undefined)
})

test('pluginTabIdsKey: equal for equal ids, round-trips, keys may hold ":"', () => {
  assert.equal(pluginTabIdsKey(['shell:a', 'shell:b']), pluginTabIdsKey(['shell:a', 'shell:b']))
  assert.notEqual(pluginTabIdsKey(['shell:a', 'shell:b']), pluginTabIdsKey(['shell:b', 'shell:a']))
  assert.deepEqual(pluginTabIdsFromKey(pluginTabIdsKey([])), [])
  assert.deepEqual(pluginTabIdsFromKey(pluginTabIdsKey(['shell:a:b', 'x:y'])), ['shell:a:b', 'x:y'])
})
