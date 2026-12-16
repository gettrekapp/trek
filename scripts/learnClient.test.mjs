// scripts/learnClient.test.mjs — the learn plugin's client half (Learn From, Suggest improvements): the notice's text for
// learn.start's and learn.suggest's answers and a pass's end, the notice store (one at a time, cleared after a while, one button), and the worktree
// menu entries (Learning… / Suggesting… while their own mode's pass runs; run starts it and shows its tab; Review on a suggestion pass's end).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createNoticeStore, NOTICE_MS, startMessage, suggestStartMessage, finishedMessage, watchFinished } from '../plugins/learn/client/notice.ts'
import { createLearnMenu } from '../plugins/learn/client/menu.ts'
import { learnTab } from '../plugins/learn/client/settingsTab.ts'
import { draftFields, draftForm, formDraft, appliedLink } from '../plugins/learn/client/suggestionView.ts'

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
  state.running = [{ worktreeId: 'w1', terminalId: 'learn-1', mode: 'learn' }]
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
  // A pass's end emits changed too (its pass dropped): the menu needs no finished listener
  assert.deepEqual(state.events.map(([n]) => n), ['changed'])
  assert.equal(state.changed.length, 1)
  await tick()
  assert.equal(state.requests.filter(([m]) => m === 'status').length, 1)
  assert.equal(told, 1)
  state.running = [{ worktreeId: 'w2', terminalId: 'x', mode: 'learn' }]
  state.events[0][1]({ projectId: 'p1' })
  await tick()
  assert.equal(told, 2)
  assert.equal(menu.items(host, { ...wt, id: 'w2' })[0].disabled, true)
  off()
})

test('menu: a new host forgets the old one: its events unsubscribed, running reset', async () => {
  const offs = []
  const a = fakeHost({ onEvent: () => () => offs.push('a-event'), onChanged: () => () => offs.push('a-changed') })
  a.state.running = [{ worktreeId: 'w1', terminalId: 'x', mode: 'learn' }]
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
  state.running = [{ worktreeId: 'w1', terminalId: 'x', mode: 'learn' }]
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

test('suggestStartMessage and finishedMessage', () => {
  assert.equal(suggestStartMessage({ started: true, terminalId: 't', sessions: 2, skipped: [] }), 'Looking for improvements in 2 sessions…')
  assert.equal(suggestStartMessage({ started: true, terminalId: 't', sessions: 1, skipped: [{ title: 'a', reason: 'r' }] }), 'Looking for improvements in 1 session… (1 skipped: no transcript)')
  assert.equal(suggestStartMessage({ started: false, reason: 'nothing-new', skipped: [] }), 'Nothing new: every session here was read for suggestions already.')
  assert.equal(suggestStartMessage({ started: false, reason: 'ended', skipped: [] }), 'The suggestion session ended before it could start; try again.')
  assert.equal(suggestStartMessage({ started: false, reason: 'no-transcripts', skipped: [{ title: 'a', reason: 'r' }] }), "No transcripts to read (1 session's transcript couldn't be read).")
  const f = (counts) => ({ projectId: 'p', worktreeId: 'w', branch: 'feat/x', mode: 'suggest', counts, sessions: 1 })
  assert.equal(finishedMessage(f({ 'quick-button': 2, workflow: 1 })), 'Suggestions from feat/x: 2 quick buttons, 1 workflow (saved off)')
  assert.equal(finishedMessage(f({ task: 1, automation: 1 })), 'Suggestions from feat/x: 1 automation, 1 task')
  assert.equal(finishedMessage(f({})), 'No suggestions from feat/x')
  assert.equal(finishedMessage({ ...f({ decision: 1 }), mode: 'learn' }), null)
})

test('notice store: a notice may carry one action', () => {
  const store = createNoticeStore({ setTimeout: () => 1, clearTimeout: () => {} })
  const run = () => {}
  store.show('Suggestions ready', { label: 'Review', run })
  assert.deepEqual([store.current().text, store.current().action.label, store.current().action.run === run], ['Suggestions ready', 'Review', true])
  store.show('plain')
  assert.equal(store.current().action, undefined)
})

test('menu: Suggest improvements beside Learn From; each busy only while its own mode runs', async () => {
  const requests = []
  const shown = []
  const focused = []
  let running = [{ worktreeId: 'w1', terminalId: 's1', mode: 'suggest' }]
  const host = {
    projectId: 'p1',
    request: async (method, params) => {
      requests.push([method, params])
      if (method === 'status') return { running }
      if (method === 'suggest') return { started: true, terminalId: 's2', sessions: 1, skipped: [] }
      throw new Error(method)
    },
    onEvent: () => () => {},
    onChanged: () => () => {},
    focusSession: (id) => focused.push(id)
  }
  const menu = createLearnMenu({ show: (text) => shown.push(text) })
  const off = menu.subscribe(() => {})
  menu.items(host, { id: 'w1' })
  await menu.refresh(host)
  const labels = () => menu.items(host, { id: 'w1' }).map((i) => [i.label, i.disabled])
  assert.deepEqual(labels(), [['Learn From', false], ['Suggesting…', true]], 'a suggestion pass does not make Learn From busy')
  running = [{ worktreeId: 'w1', terminalId: 's0', mode: 'learn' }]
  await menu.refresh(host)
  assert.deepEqual(labels(), [['Learning…', true], ['Suggest improvements', false]], 'a Learn pass does not make Suggest improvements busy')
  running = [{ worktreeId: 'w1', terminalId: 's0', mode: 'learn' }, { worktreeId: 'w1', terminalId: 's1', mode: 'suggest' }]
  await menu.refresh(host)
  assert.deepEqual(labels(), [['Learning…', true], ['Suggesting…', true]])
  running = [{ worktreeId: 'w1', terminalId: 's0' }]
  await menu.refresh(host)
  assert.deepEqual(labels(), [['Learning…', true], ['Suggest improvements', false]], 'an older server (no mode) runs Learn passes only')
  running = []
  await menu.refresh(host)
  const [, suggest] = menu.items(host, { id: 'w1' })
  assert.equal(suggest.label, 'Suggest improvements')
  suggest.run()
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(requests.find((r) => r[0] === 'suggest'), ['suggest', { projectId: 'p1', worktreeId: 'w1' }])
  assert.deepEqual([shown.at(-1), focused.at(-1)], ['Looking for improvements in 1 session…', 's2'])
  off()
})

test('menu: a failed suggest shows why', async () => {
  const shown = []
  const { host } = fakeHost({ request: async (method) => (method === 'status' ? { running: [] } : Promise.reject(new Error('boom'))) })
  const menu = createLearnMenu({ show: (t) => shown.push(t) })
  menu.items(host, wt)[1].run()
  await tick()
  assert.deepEqual(shown, ['Suggest improvements failed: boom'])
})

test('watchFinished (the overlay): a suggestion pass finishing shows its notice with Review (Suggestions tab, plugin settings); a Learn pass finishing shows none; the unsubscribe stops it', () => {
  const opened = []
  const offs = []
  const { host, state } = fakeHost({ openPage: (page) => opened.push(page), onEvent: (n, l) => { state.events.push([n, l]); return () => offs.push(n) } })
  const shown = []
  const off = watchFinished(host, (text, action) => shown.push([text, action]))
  assert.deepEqual(state.events.map(([n]) => n), ['finished'])
  const finished = state.events[0][1]
  finished({ projectId: 'p1', worktreeId: 'w1', branch: 'b', mode: 'learn', counts: { decision: 1 }, sessions: 1 })
  assert.deepEqual(shown, [])
  finished({ projectId: 'p1', worktreeId: 'w1', branch: 'b', mode: 'suggest', counts: { task: 2 }, sessions: 1 })
  assert.equal(shown.length, 1)
  const [text, action] = shown[0]
  assert.deepEqual([text, action.label], ['Suggestions from b: 2 tasks', 'Review'])
  learnTab.set('knowledge')
  action.run()
  assert.deepEqual([opened, learnTab.current()], [['pluginSettings'], 'suggestions'])
  learnTab.set('knowledge')
  off()
  assert.deepEqual(offs, ['finished'])
})

test('menu: no finished listener of its own (the overlay shows the notice, once)', async () => {
  const { host, state } = fakeHost()
  const shown = []
  const menu = createLearnMenu({ show: (t) => shown.push(t) })
  const off = menu.subscribe(() => {})
  menu.items(host, wt)
  await tick()
  assert.equal(state.events.some(([n]) => n === 'finished'), false)
  off()
})

test('learnTab: set tells subscribers only on a change', () => {
  const seen = []
  const off = learnTab.subscribe(() => seen.push(learnTab.current()))
  learnTab.set('knowledge')
  learnTab.set('suggestions')
  learnTab.set('suggestions')
  learnTab.set('knowledge')
  off()
  learnTab.set('suggestions')
  learnTab.set('knowledge')
  assert.deepEqual(seen, ['suggestions', 'knowledge'])
})

const sug = (target, draft, extra = {}) => ({ id: 's1', target, title: 't', why: 'w', evidence: [], draft, status: 'open', source: { worktreeId: 'w', branch: 'b', at: '' }, createdAt: '', updatedAt: '', ...extra })

test('draftFields: what each target shows', () => {
  assert.deepEqual(draftFields(sug('quick-button', { list: 'global', label: 'Test', text: 'npm test' })), [
    { label: 'Bar', value: 'Global tabs' }, { label: 'Label', value: 'Test' }, { label: 'Text', value: 'npm test', mono: true }
  ])
  const au = draftFields(sug('automation', { name: 'PR check', prompt: 'Check', cron: '0 9 * * 1-5', timezone: 'UTC' }))
  assert.deepEqual(au.map((f) => f.label), ['Name', 'Schedule', 'Prompt'])
  assert.match(au[1].value, /0 9 \* \* 1-5/)
  assert.match(au[1].value, /UTC/)
  assert.deepEqual(draftFields(sug('session-type', { name: 'R', systemPrompt: '', initialMessage: 'Go' })).map((f) => f.label), ['Name', 'First message'])
  assert.deepEqual(draftFields(sug('task', { title: 'Docs', details: '' })).map((f) => f.label), ['Title'])
  assert.deepEqual(draftFields(sug('workflow', { workflowId: 'w1', name: 'Fix loop', steps: 3 })), [{ label: 'Workflow', value: 'Fix loop (3 steps, saved off)' }])
})

test('draftForm and formDraft: an editable draft round-trips through its form', () => {
  const d = { list: 'worktree', label: 'Test', text: 'npm test' }
  assert.deepEqual(formDraft('quick-button', draftForm('quick-button', d)), d)
  const a = { name: 'PR', prompt: 'p', cron: '0 9 * * *' }
  assert.deepEqual(formDraft('automation', draftForm('automation', a)), a)
  assert.deepEqual(formDraft('session-type', { name: 'R', systemPrompt: 's', initialMessage: '' }), { name: 'R', systemPrompt: 's' })
  assert.deepEqual(formDraft('task', { title: 'T', details: 'd' }), { title: 'T', details: 'd' })
  // whitespace-only optional fields are left out
  assert.deepEqual(formDraft('automation', { name: 'PR', prompt: 'p', cron: '0 9 * * *', timezone: '  ' }), a)
  assert.deepEqual(formDraft('automation', { name: 'PR', prompt: 'p', cron: '0 9 * * *', timezone: ' UTC ' }), { ...a, timezone: 'UTC' })
  assert.deepEqual(formDraft('session-type', { name: 'R', systemPrompt: 's', initialMessage: ' \n ' }), { name: 'R', systemPrompt: 's' })
})

test('appliedLink: where an accepted suggestion went', () => {
  assert.deepEqual(appliedLink(sug('automation', {}, { status: 'accepted' })), { text: 'Added, off — open Automations', page: 'automations' })
  assert.deepEqual(appliedLink(sug('workflow', {}, { status: 'accepted' })), { text: 'Saved off — open Workflows', page: 'workflows' })
  assert.deepEqual(appliedLink(sug('task', {}, { status: 'accepted' })), { text: 'Added — open Tasks', page: 'tasks' })
  assert.deepEqual(appliedLink(sug('quick-button', { list: 'worktree' }, { status: 'accepted' })), { text: "Added to worktree tabs' button bar", page: null })
  assert.deepEqual(appliedLink(sug('session-type', {}, { status: 'accepted' })), { text: 'Added to the + menu', page: null })
  assert.equal(appliedLink(sug('task', {})), null)
})
