// scripts/previewClient.test.mjs — the preview plugin's client half (hosted previews P3): its pure
// model, store, poll and API wrappers against a fake host.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  branchKey, chipView, panelDot, deployBlocker, statusDelayMs, formatBytes, formatAgo, hostOf, worktreeForBranch, patched, branchEnvText, accountChanged
} from '../plugins/preview/client/model.ts'

test('branchKey', () => {
  assert.equal(branchKey('r', 'feature/x'), 'r\u0000feature/x')
})

test('chipView: label, tone, and what a click does', () => {
  assert.equal(chipView(undefined), null)
  assert.equal(chipView({ state: 'none' }), null)
  assert.deepEqual(chipView({ state: 'live', url: 'https://a.b' }), { label: 'Preview · Live', tone: 'live', click: 'open' })
  assert.deepEqual(chipView({ state: 'sleeping', url: 'https://a.b' }), { label: 'Preview · Sleeping', tone: 'sleeping', click: 'open' })
  assert.deepEqual(chipView({ state: 'building' }), { label: 'Preview · Building…', tone: 'busy', click: 'panel' })
  assert.deepEqual(chipView({ state: 'creating' }), { label: 'Preview · Building…', tone: 'busy', click: 'panel' })
  assert.deepEqual(chipView({ state: 'failed' }), { label: 'Preview · Failed', tone: 'failed', click: 'panel' })
  assert.deepEqual(chipView({ state: 'signed-out' }), { label: 'Preview · Signed out', tone: 'muted', click: 'panel' })
  assert.deepEqual(chipView({ state: 'offline' }), { label: 'Preview · Offline', tone: 'muted', click: 'panel' })
  assert.deepEqual(chipView({ state: 'live' }), { label: 'Preview · Live', tone: 'live', click: 'panel' }, 'no url: the panel')
})

test('panelDot', () => {
  assert.equal(panelDot(undefined), undefined)
  assert.equal(panelDot({ state: 'live' }), 'running')
  assert.equal(panelDot({ state: 'building' }), 'attention')
  assert.equal(panelDot({ state: 'creating' }), 'attention')
  assert.equal(panelDot({ state: 'failed' }), 'exited')
  assert.equal(panelDot({ state: 'sleeping' }), undefined)
})

test('deployBlocker: account first, then service and port', () => {
  assert.equal(deployBlocker({ configured: false }, { service: 'web', port: 80 }), 'account')
  assert.equal(deployBlocker({ configured: true }, {}), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: 'web' }), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: ' ', port: 80 }), 'service')
  assert.equal(deployBlocker({ configured: true }, { service: 'web', port: 80 }), null)
  for (const port of [0, -1, 65536, 80.5, '80', true]) assert.equal(deployBlocker({ configured: true }, { service: 'web', port }), 'service', String(port))
  assert.equal(deployBlocker({ configured: true }, { service: 'web', port: 65535 }), null)
  assert.equal(deployBlocker(null, { service: 'web', port: 80 }), null, 'account unknown yet: let the server say')
})

test('statusDelayMs: fast while building or deploying, slow otherwise', () => {
  assert.equal(statusDelayMs('building', false), 15_000)
  assert.equal(statusDelayMs('creating', false), 15_000)
  assert.equal(statusDelayMs(undefined, true), 15_000)
  assert.equal(statusDelayMs('live', false), 60_000)
  assert.equal(statusDelayMs(undefined, false), 0, 'never asked: now')
})

test('formatting', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB')
  const now = 1_000_000_000
  assert.equal(formatAgo(now - 20_000, now), 'just now')
  assert.equal(formatAgo(now - 5 * 60_000, now), '5 min ago')
  assert.equal(formatAgo(now - 3 * 3600_000, now), '3 h ago')
  assert.equal(formatAgo(now - 2 * 86400_000, now), '2 d ago')
  assert.equal(hostOf('https://x-abc.preview.dev/'), 'x-abc.preview.dev')
  assert.equal(hostOf('not a url'), 'not a url')
})

test('worktreeForBranch: a present worktree on the branch', () => {
  const repos = [{ id: 'r', worktrees: [
    { id: 'a', branch: 'feature/x', missing: true },
    { id: 'b', branch: 'feature/x', missing: false },
    { id: 'c', branch: 'main', missing: false }
  ] }]
  assert.equal(worktreeForBranch(repos, 'r', 'feature/x')?.id, 'b')
  assert.equal(worktreeForBranch(repos, 'r', 'nope'), undefined)
  assert.equal(worktreeForBranch(repos, 'other', 'main'), undefined)
})

test('patched and branchEnvText', () => {
  assert.deepEqual(patched({ service: 'a', port: 1 }, { port: 2, size: undefined }), { service: 'a', port: 2 })
  assert.deepEqual(patched({ size: 'shared-2x' }, { size: undefined }), {})
  assert.equal(branchEnvText({ branchSettings: { b: { env: 'A=1' } } }, 'b'), 'A=1')
  assert.equal(branchEnvText({ branchSettings: {} }, 'b'), '')
  assert.equal(branchEnvText(undefined, 'b'), '')
})

import { previewApi } from '../plugins/preview/client/api.ts'
import { usePreviewStore } from '../plugins/preview/client/store.ts'
import { refreshRecords, refreshStatus, dueStatuses } from '../plugins/preview/client/poll.ts'

/** A fake ClientPluginHost: request answers from `answers[method]` (a value or a function of params) and records calls */
function fakeHost(answers = {}, repos = []) {
  const calls = []
  return {
    calls,
    projectId: 'p1',
    isCurrent: () => true,
    repos: () => repos,
    request: async (method, params = {}, options) => {
      calls.push({ method, params, options })
      const a = answers[method]
      if (a instanceof Error) throw a
      return typeof a === 'function' ? a(params) : a
    }
  }
}
const repoWith = (worktrees) => [{ id: 'r', name: 'r', path: '/r', settings: {}, branchSettings: {}, worktrees }]
const wt = (id, branch, more = {}) => ({ id, repoId: 'r', path: `/${id}`, branch, isMain: false, missing: false, ...more })

test('api: project id on every worktree call; deploy has a long timeout and passes service/port', async () => {
  const host = fakeHost({ deploy: { deployId: 'd1', url: 'https://u' }, status: { state: 'none' }, log: { deployId: null, lines: [], done: true } })
  const api = previewApi(host)
  await api.deploy('w1', { service: 'web', port: 80 })
  await api.deploy('w1')
  await api.status('w1')
  await api.log('w1', 5)
  assert.deepEqual(host.calls[0].params, { projectId: 'p1', worktreeId: 'w1', service: 'web', port: 80 })
  assert.ok(host.calls[0].options.timeoutMs >= 30 * 60_000)
  assert.deepEqual(host.calls[1].params, { projectId: 'p1', worktreeId: 'w1' })
  assert.deepEqual(host.calls[3].params, { projectId: 'p1', worktreeId: 'w1', after: 5 })
})

test('refreshRecords and refreshStatus fill the store; a record gone drops its status', async () => {
  usePreviewStore.getState().reset()
  let list = [{ repoId: 'r', branch: 'feature/x', url: 'https://u', size: 'shared-1x' }]
  const host = fakeHost({ list: () => list, status: { state: 'live', url: 'https://u' } }, repoWith([wt('w1', 'feature/x')]))
  await refreshRecords(host)
  assert.deepEqual(Object.keys(usePreviewStore.getState().records), ['r\u0000feature/x'])
  await refreshStatus(host, 'r', 'feature/x')
  assert.equal(usePreviewStore.getState().statuses['r\u0000feature/x'].status.state, 'live')
  list = []
  await refreshRecords(host)
  assert.deepEqual(usePreviewStore.getState().records, {})
  assert.deepEqual(usePreviewStore.getState().statuses, {})
})

test('refreshStatus with no worktree on the branch in this window asks nothing', async () => {
  usePreviewStore.getState().reset()
  const host = fakeHost({ status: { state: 'live' } }, repoWith([]))
  await refreshStatus(host, 'r', 'feature/x')
  assert.equal(host.calls.length, 0)
})

test('dueStatuses: recorded branches with a worktree here, when their delay has passed', () => {
  const now = 1_000_000
  const records = { 'r\u0000a': { repoId: 'r', branch: 'a' }, 'r\u0000b': { repoId: 'r', branch: 'b' }, 'r\u0000c': { repoId: 'r', branch: 'c' } }
  const statuses = {
    'r\u0000a': { status: { state: 'live' }, at: now - 30_000 },
    'r\u0000b': { status: { state: 'building' }, at: now - 20_000 }
  }
  const repos = repoWith([wt('wa', 'a'), wt('wb', 'b')])
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, now), [['r', 'b']])
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, now + 40_000).map((x) => x[1]).sort(), ['a', 'b'])
  assert.deepEqual(dueStatuses(records, {}, {}, repoWith([wt('wc', 'c')]), now), [['r', 'c']], 'never asked: now')
})

test('store actions: busy per branch, errors per branch, account', () => {
  const s = usePreviewStore.getState()
  s.reset()
  s.setBusy('k', 'deploy')
  assert.equal(usePreviewStore.getState().busy.k, 'deploy')
  s.setBusy('k', null)
  assert.equal(usePreviewStore.getState().busy.k, undefined)
  s.setError('k', 'boom')
  assert.equal(usePreviewStore.getState().errors.k, 'boom')
  s.setError('k', null)
  assert.equal(usePreviewStore.getState().errors.k, undefined)
  s.setAccount({ configured: true, url: 'https://x' })
  assert.equal(usePreviewStore.getState().account.configured, true)
})

import { readFileSync } from 'node:fs'
import { previewPanelEntry } from '../plugins/preview/client/panelEntry.ts'

test('panel entry: any worktree on a branch; the dot from the status', () => {
  usePreviewStore.getState().reset()
  const host = fakeHost({}, repoWith([]))
  assert.equal(previewPanelEntry(host, wt('w', undefined)), null)
  assert.deepEqual(previewPanelEntry(host, wt('w', 'b')), { label: 'Preview', title: 'Deploy this branch to Trek Cloud for a public URL' })
  usePreviewStore.getState().setStatus('r\u0000b', { state: 'live', url: 'https://u' })
  assert.equal(previewPanelEntry(host, wt('w', 'b')).dot, 'running')
  usePreviewStore.getState().reset()
})

// builtin.client.ts pulls in .tsx client halves (and their CSS), which plain Node can't load: its
// array literal and the plugin's index, read as text (as simClient.test.mjs does).
test('registered right before campsite, the server order; fills its slots', () => {
  const source = readFileSync(new URL('../plugins/builtin.client.ts', import.meta.url), 'utf8')
  const list = /BUILTIN_CLIENT_PLUGINS[^=]*=\s*\[([^\]]*)\]/.exec(source)
  assert.ok(list, 'BUILTIN_CLIENT_PLUGINS is an array literal')
  const ids = list[1].replace(/\/\/.*$/gm, '').split(',').map((e) => e.trim()).filter(Boolean)
  assert.equal(ids.at(-1), 'campsiteClientPlugin')
  assert.equal(ids.at(-2), 'previewClientPlugin')
  assert.match(source, /import \{ previewClientPlugin \} from '\.\/preview\/client\/index\.tsx'/)
  const index = readFileSync(new URL('../plugins/preview/client/index.tsx', import.meta.url), 'utf8')
  for (const slot of ['worktreePanel', 'worktreeChip', 'sidebarBadge', 'hoverRow', 'repoSettings', 'settings', 'Runtime']) {
    assert.match(index, new RegExp(`\\b${slot}\\s*:`), slot)
  }
})

import { errorText, appendLog, firstPortOf } from '../plugins/preview/client/model.ts'
import { ClientError } from '../src/shared/client/connection.ts'

test('errorText: busy and signed-out read as sentences; others pass the server message', () => {
  // What host.request rejects with: the SDK's ClientError (code, message, details.reason)
  assert.equal(errorText(new ClientError('CONFLICT', 'a deploy is already running', { reason: 'busy' })), 'A deploy is already running.')
  assert.equal(errorText({ code: 'CONFLICT', message: '', details: { reason: 'busy' } }), 'Busy: try again in a moment.')
  assert.equal(
    errorText(new ClientError('NOT_SIGNED_IN', 'x')),
    'Trek Cloud rejected the API key, or none is set. Set it in Settings → Plugins → Preview environments.'
  )
  assert.equal(errorText(new ClientError('BAD_REQUEST', 'the snapshot is too large', { reason: 'too-large' })), 'the snapshot is too large')
  assert.equal(errorText(new Error('boom')), 'boom')
  assert.equal(errorText('plain'), 'plain')
})

test('appendLog keeps the last 2000 lines', () => {
  const lines = appendLog([], Array.from({ length: 1500 }, (_, i) => ({ seq: i + 1, text: `l${i + 1}` })))
  assert.equal(lines.length, 1500)
  const more = appendLog(lines, Array.from({ length: 1000 }, (_, i) => ({ seq: 1501 + i, text: `m${i}` })))
  assert.equal(more.length, 2000)
  assert.equal(more.at(-1).text, 'm999')
  assert.equal(more[0].text, 'l501')
})

test('firstPortOf', () => {
  assert.equal(firstPortOf([{ name: 'web', ports: [80, 443] }], 'web'), 80)
  assert.equal(firstPortOf([{ name: 'web', ports: [] }], 'web'), undefined)
  assert.equal(firstPortOf([], 'web'), undefined)
})

test('a failed status call is timestamped: the branch is asked again after its delay, not every tick', async () => {
  usePreviewStore.getState().reset()
  const records = { 'r\u0000a': { repoId: 'r', branch: 'a' } }
  const repos = repoWith([wt('wa', 'a')])
  const host = fakeHost({ status: new Error('link down') }, repos)
  const before = Date.now()
  await refreshStatus(host, 'r', 'a')
  const { statuses, askedAt } = usePreviewStore.getState()
  assert.equal(statuses['r\u0000a'], undefined)
  assert.ok(askedAt['r\u0000a'] >= before)
  const t = askedAt['r\u0000a']
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, t + 1_000, askedAt), [])
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, t + 60_000, askedAt), [['r', 'a']])
  // the store's own askedAt is the default
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, t + 1_000), [])
})

test('a failed ask after a known state waits that state\'s delay from the attempt', () => {
  const records = { 'r\u0000a': { repoId: 'r', branch: 'a' } }
  const repos = repoWith([wt('wa', 'a')])
  const statuses = { 'r\u0000a': { status: { state: 'building' }, at: 1000 } }
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, 20_000, { 'r\u0000a': 10_000 }), [])
  assert.deepEqual(dueStatuses(records, statuses, {}, repos, 26_000, { 'r\u0000a': 10_000 }), [['r', 'a']])
})

test('a status answer is stored only for the worktree it was asked for, and only while current', async () => {
  usePreviewStore.getState().reset()
  let repos = repoWith([wt('w1', 'feature/x')])
  const host = { ...fakeHost({}, []), repos: () => repos }
  host.request = async () => {
    repos = repoWith([wt('w2', 'feature/x')]) // the branch moved to another worktree meanwhile
    return { state: 'live' }
  }
  await refreshStatus(host, 'r', 'feature/x')
  assert.deepEqual(usePreviewStore.getState().statuses, {})
  let current = true
  const host2 = { ...fakeHost({}, []), repos: () => repoWith([wt('w1', 'feature/x')]), request: async () => { current = false; return { state: 'live' } }, isCurrent: () => current }
  await refreshStatus(host2, 'r', 'feature/x')
  assert.deepEqual(usePreviewStore.getState().statuses, {})
  const host3 = fakeHost({ status: { state: 'live' } }, repoWith([wt('w1', 'feature/x')]))
  await refreshStatus(host3, 'r', 'feature/x')
  assert.equal(usePreviewStore.getState().statuses['r\u0000feature/x'].status.state, 'live')
})

test('api.log can name the deploy', async () => {
  const host = fakeHost({ log: { deployId: 'd', lines: [], done: true } })
  const api = previewApi(host)
  await api.log('w1', 5, 'd9')
  await api.log('w1', 0)
  assert.deepEqual(host.calls[0].params, { projectId: 'p1', worktreeId: 'w1', after: 5, deployId: 'd9' })
  assert.deepEqual(host.calls[1].params, { projectId: 'p1', worktreeId: 'w1', after: 0 })
})

test('appendLog drops lines it already has (an overlapping read)', () => {
  const l = (seq) => ({ seq, text: `l${seq}` })
  const prev = appendLog([], [l(1), l(2), l(3)])
  assert.deepEqual(appendLog(prev, [l(2), l(3), l(4)]).map((x) => x.seq), [1, 2, 3, 4])
  assert.deepEqual(appendLog(prev, [l(1), l(3)]).map((x) => x.seq), [1, 2, 3])
  assert.deepEqual(appendLog([], [l(5), l(5), l(6)]).map((x) => x.seq), [5, 6])
})

import { safeUrl } from '../plugins/preview/client/model.ts'

test('safeUrl: only http(s) URLs', () => {
  assert.equal(safeUrl('https://x-abc.preview.dev'), 'https://x-abc.preview.dev')
  assert.equal(safeUrl('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a')
  for (const u of ['javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'not a url', '', undefined, null]) {
    assert.equal(safeUrl(u), null, String(u))
  }
})

test('a none status drops the branch\'s record and status at once', async () => {
  usePreviewStore.getState().reset()
  const host = fakeHost({ list: [{ repoId: 'r', branch: 'feature/x', url: 'https://u', size: 'shared-1x' }, { repoId: 'r', branch: 'b', url: 'https://v', size: 'shared-1x' }], status: { state: 'live', url: 'https://u' } }, repoWith([wt('w1', 'feature/x')]))
  await refreshRecords(host)
  await refreshStatus(host, 'r', 'feature/x')
  assert.equal(usePreviewStore.getState().statuses['r\u0000feature/x'].status.state, 'live')
  const gone = fakeHost({ status: { state: 'none' } }, repoWith([wt('w1', 'feature/x')]))
  await refreshStatus(gone, 'r', 'feature/x')
  const s = usePreviewStore.getState()
  assert.deepEqual(Object.keys(s.records), ['r\u0000b'])
  assert.equal(s.statuses['r\u0000feature/x'], undefined)
  assert.equal(s.askedAt['r\u0000feature/x'], undefined)
})

test('accountChanged: only a different configured flag or url counts', () => {
  const a = { configured: true, url: 'https://x' }
  assert.equal(accountChanged(null, a), false, 'the first read is not a change')
  assert.equal(accountChanged(a, { ...a }), false)
  assert.equal(accountChanged(a, { configured: false, url: 'https://x' }), true)
  assert.equal(accountChanged(a, { configured: true, url: 'https://y' }), true)
})

test('forgetStatuses clears statuses and asks, keeps records', () => {
  const s = usePreviewStore.getState()
  s.reset()
  s.setRecords({ k: { repoId: 'r', branch: 'b', url: 'https://a.b' } })
  s.setStatus('k', { state: 'live' })
  s.setAsked('k')
  s.forgetStatuses()
  const n = usePreviewStore.getState()
  assert.deepEqual(n.statuses, {})
  assert.deepEqual(n.askedAt, {})
  assert.deepEqual(Object.keys(n.records), ['k'])
})

test('a failed ask while deploying waits the fast delay, otherwise the slow one', () => {
  const records = { 'r\u0000a': { repoId: 'r', branch: 'a' } }
  const repos = repoWith([wt('wa', 'a')])
  const asked = { 'r\u0000a': 10_000 }
  assert.deepEqual(dueStatuses(records, {}, { 'r\u0000a': 'deploy' }, repos, 26_000, asked), [['r', 'a']])
  assert.deepEqual(dueStatuses(records, {}, {}, repos, 26_000, asked), [])
})
