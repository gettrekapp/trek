// scripts/learnClient.test.mjs — the learn plugin's client half (Learn From): the notice's text for
// learn.start's answers, the notice store (one at a time, cleared after a while), and the worktree
// menu entry (Learning… while its pass runs; run starts it and shows its tab).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createNoticeStore, NOTICE_MS, startMessage } from '../plugins/learn/client/notice.ts'
import { createLearnMenu } from '../plugins/learn/client/menu.ts'

test('startMessage: started, nothing new, no transcripts, with skipped counts', () => {
  assert.equal(startMessage({ started: true, terminalId: 't', sessions: 2, skipped: [] }), 'Learning from 2 sessions…')
  assert.equal(startMessage({ started: true, terminalId: 't', sessions: 1, skipped: [{ title: 'a', reason: 'r' }] }), 'Learning from 1 session… (1 skipped: no transcript)')
  assert.equal(startMessage({ started: false, reason: 'nothing-new', skipped: [] }), 'Nothing new to learn: every session here was learned from already.')
  assert.equal(startMessage({ started: false, reason: 'ended', skipped: [] }), 'The Learn session ended before it could start; try again.')
  assert.equal(startMessage({ started: false, reason: 'no-transcripts', skipped: [{ title: 'a', reason: 'r' }] }), "No transcripts to learn from (1 session's transcript couldn't be read).")
  assert.equal(startMessage({ started: false, reason: 'no-transcripts', skipped: [{ title: 'a', reason: 'r' }, { title: 'b', reason: 'r' }] }), "No transcripts to learn from (2 sessions' transcripts couldn't be read).")
})

test('notice store: show, auto-clear after the timeout, subscribe; a new notice replaces the old and its timer', () => {
  const timers = []
  const cleared = []
  const store = createNoticeStore({ setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length }, clearTimeout: (h) => cleared.push(h) })
  const seen = []
  const off = store.subscribe(() => seen.push(store.current()?.text ?? null))
  store.show('hi')
  assert.equal(timers[0].ms, NOTICE_MS)
  store.show('again')
  assert.deepEqual(cleared, [1])
  timers[1].f()
  assert.deepEqual(seen, ['hi', 'again', null])
  off()
  store.show('unseen')
  assert.equal(seen.length, 3)
})

const wt = { id: 'w1', repoId: 'r1', path: '/wt', branch: 'b', isMain: false, missing: false }
const fakeHost = (over = {}) => {
  const state = { requests: [], focused: [], running: [], events: [], changed: [] }
  const host = {
    projectId: 'p1',
    request: async (method, params) => {
      state.requests.push([method, params])
      return method === 'status' ? { running: state.running } : { started: true, terminalId: 'learn-1', sessions: 1, skipped: [] }
    },
    onEvent: (name, l) => { state.events.push([name, l]); return () => {} },
    onChanged: (l) => { state.changed.push(l); return () => {} },
    focusSession: (t) => state.focused.push(t),
    ...over
  }
  return { host, state }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

test('menu: Learn From; disabled while its pass runs; run starts it and focuses the tab', async () => {
  const { host, state } = fakeHost()
  const shown = []
  const menu = createLearnMenu({ show: (t) => shown.push(t) })
  const [item] = menu.items(host, wt)
  assert.deepEqual([item.label, item.disabled], ['Learn From', false])
  item.run()
  await tick()
  assert.deepEqual(state.requests.filter(([m]) => m === 'start'), [['start', { projectId: 'p1', worktreeId: 'w1' }]])
  // items() with no subscriber reads nothing; the start's answer reads learn.status
  assert.deepEqual(state.requests.map(([m]) => m), ['start', 'status'])
  assert.deepEqual([state.focused, shown], [['learn-1'], ['Learning from 1 session…']])
  state.running = [{ worktreeId: 'w1', terminalId: 'learn-1' }]
  await menu.refresh(host)
  assert.deepEqual([menu.items(host, wt)[0].label, menu.items(host, wt)[0].disabled], ['Learning…', true])
  assert.deepEqual(menu.items(host, { ...wt, id: '' }), [])
  assert.deepEqual(menu.items(host, { ...wt, missing: true }), [])
})

test('menu: watches its host once (changed events and reconnects refresh, and tell subscribers)', async () => {
  const { host, state } = fakeHost()
  const menu = createLearnMenu({ show: () => {} })
  let told = 0
  const off = menu.subscribe(() => told++)
  menu.items(host, wt)
  menu.items(host, { ...wt, id: 'w2' })
  assert.deepEqual(state.events.map(([n]) => n), ['changed'])
  assert.equal(state.changed.length, 1)
  await tick()
  assert.equal(state.requests.filter(([m]) => m === 'status').length, 1)
  assert.equal(told, 1)
  state.running = [{ worktreeId: 'w2', terminalId: 'x' }]
  state.events[0][1]({ projectId: 'p1' })
  await tick()
  assert.equal(told, 2)
  assert.equal(menu.items(host, { ...wt, id: 'w2' })[0].disabled, true)
  off()
})

test('menu: a new host forgets the old one: its events unsubscribed, running reset', async () => {
  const offs = []
  const a = fakeHost({ onEvent: () => () => offs.push('a-event'), onChanged: () => () => offs.push('a-changed') })
  a.state.running = [{ worktreeId: 'w1', terminalId: 'x' }]
  const menu = createLearnMenu({ show: () => {} })
  const off = menu.subscribe(() => {})
  menu.items(a.host, wt)
  await tick()
  assert.equal(menu.items(a.host, wt)[0].disabled, true)
  let resolveStatus
  const b = fakeHost({ request: (method) => (method === 'status' ? new Promise((r) => { resolveStatus = r }) : Promise.resolve({})) })
  assert.equal(menu.items(b.host, wt)[0].disabled, false, "the old host's running set is not the new one's")
  assert.deepEqual(offs, ['a-event', 'a-changed'])
  resolveStatus({ running: [] })
  await tick()
  off()
})

test('menu: items() with no subscriber (a right-click) watches nothing; the first subscribe watches the host items() saw', async () => {
  const { host, state } = fakeHost()
  const menu = createLearnMenu({ show: () => {} })
  const told = []
  const unknown = menu.subscribe(() => told.push('early'))
  unknown()
  menu.items(host, wt)
  menu.items(host, { ...wt, id: 'w2' })
  assert.deepEqual([state.events.length, state.changed.length, state.requests.length], [0, 0, 0])
  state.running = [{ worktreeId: 'w1', terminalId: 'x' }]
  const off = menu.subscribe(() => told.push('refreshed'))
  assert.deepEqual([state.events.map(([n]) => n), state.changed.length], [['changed'], 1])
  await tick()
  assert.deepEqual(state.requests.map(([m]) => m), ['status'])
  assert.deepEqual(told, ['refreshed'])
  assert.equal(menu.items(host, wt)[0].disabled, true)
  off()
})

test('menu: the last unsubscribe stops watching; the next subscribe watches again', async () => {
  const offs = []
  const { host, state } = fakeHost({ onEvent: (n, l) => { state.events.push([n, l]); return () => offs.push('event') }, onChanged: (l) => { state.changed.push(l); return () => offs.push('changed') } })
  const menu = createLearnMenu({ show: () => {} })
  const off1 = menu.subscribe(() => {})
  const off2 = menu.subscribe(() => {})
  menu.items(host, wt)
  await tick()
  off1()
  assert.deepEqual(offs, [], 'one listener left: still watching')
  off2()
  assert.deepEqual(offs, ['event', 'changed'])
  const statuses = state.requests.filter(([m]) => m === 'status').length
  menu.items(host, wt)
  assert.equal(state.events.length, 1, 'a right-click alone does not watch')
  const off3 = menu.subscribe(() => {})
  assert.equal(state.events.length, 2, 'watching again')
  assert.equal(state.requests.filter(([m]) => m === 'status').length, statuses + 1)
  off3()
})

test('menu: a failed start shows why; a failed status reads as nothing running', async () => {
  const shown = []
  const { host } = fakeHost({
    request: async (method) => {
      if (method === 'status') throw new Error('offline')
      throw new Error('boom')
    }
  })
  const menu = createLearnMenu({ show: (t) => shown.push(t) })
  const [item] = menu.items(host, wt)
  await tick()
  item.run()
  await tick()
  assert.deepEqual(shown, ['Learn From failed: boom'])
  assert.equal(menu.items(host, wt)[0].disabled, false)
})

test('menu: an answer that did not start shows its reason and focuses nothing', async () => {
  const shown = []
  const { host, state } = fakeHost({
    request: async (method) => (method === 'status' ? { running: [] } : { started: false, reason: 'nothing-new', skipped: [] })
  })
  const menu = createLearnMenu({ show: (t) => shown.push(t) })
  menu.items(host, wt)[0].run()
  await tick()
  assert.deepEqual([shown, state.focused], [['Nothing new to learn: every session here was learned from already.'], []])
})

test('the client half fills worktreeMenu, overlay and settings; registered right after github', () => {
  const index = readFileSync(new URL('../plugins/learn/client/index.tsx', import.meta.url), 'utf8')
  for (const key of ['worktreeMenu', 'overlay', 'settings']) assert.match(index, new RegExp(`\\b${key}\\s*:`), key)
  const builtin = readFileSync(new URL('../plugins/builtin.client.ts', import.meta.url), 'utf8')
  const list = /BUILTIN_CLIENT_PLUGINS[^=]*=\s*\[([^\]]*)\]/.exec(builtin)
  const names = list[1].replace(/\/\/.*$/gm, '').split(',').map((e) => e.trim()).filter(Boolean)
  assert.equal(names.indexOf('learnClientPlugin'), names.indexOf('githubClientPlugin') + 1)
})
