// scripts/workerOverlay.test.mjs — worker rows in the home project, and who owns each id.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decodePtyId, encodePtyId } from '../server/src/workers/ptyIds.ts'
import { composeProject, composeWithIndex, ownershipIndex } from '../server/src/workers/overlay.ts'

const session = (id, ptyId) => ({ id, title: id, llm: { provider: 'claude' }, status: 'idle', queue: [], ...(ptyId ? { ptyId } : {}) })
const wt = (id, branch, extra = {}) => ({ id, name: branch, path: `/w/${branch}`, branch, isMain: false, loaded: false, sessions: [], ...extra })
const home = () => ({
  id: 'hp', name: 'Home', settings: {}, globalSessions: [],
  repositories: [{ id: 'hr', name: 'r', path: '/h/r', branchData: {}, worktrees: [wt('hmain', 'main', { isMain: true }), wt('h1', 'feat-a')] }],
  workers: [{ id: 'k1', url: 'ws://x', name: 'Box', accepting: true }]
})
const workerProject = () => ({
  id: 'wp', name: 'Home · worker', settings: {}, globalSessions: [], workerOf: { serverId: 's', projectId: 'hp' },
  repositories: [{ id: 'wr', name: 'r', path: '/k/r', branchData: { 'feat-b': { note: 'ignored' } }, worktrees: [
    wt('kmain', 'main', { isMain: true, path: '/k/r' }),
    wt('k1w', 'feat-b', { loaded: true, sessions: [session('ks1', 'p9')] })
  ] }]
})

test('pty ids: encode, decode, and a home id decodes to nothing', () => {
  assert.equal(encodePtyId(3, 'abc'), 'w3:abc')
  assert.deepEqual(decodePtyId('w3:abc'), { index: 3, ptyId: 'abc' })
  assert.equal(decodePtyId('abc'), undefined)
  assert.equal(decodePtyId('wx:abc'), undefined)
  assert.deepEqual(decodePtyId('w12:a:b'), { index: 12, ptyId: 'a:b' })
})

test('composeProject appends worker rows to the matching repository, the worker’s main checkout first', () => {
  const out = composeProject(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: workerProject(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  const rows = out.repositories[0].worktrees
  assert.deepEqual(rows.map((w) => w.id), ['hmain', 'h1', 'kmain', 'k1w'])
  const k1w = rows.find((w) => w.id === 'k1w')
  assert.deepEqual(k1w.server, { id: 'k1', name: 'Box' })
  assert.equal(k1w.sessions[0].ptyId, 'w1:p9')
  assert.equal('serverOffline' in k1w, false)
  assert.deepEqual(out.repositories[0].branchData, {}, 'branch data is home’s only')
  assert.deepEqual(out.workerStatus, { k1: { state: 'connected' } })
})

test('composeProject marks an offline worker’s rows, and leaves the input untouched', () => {
  const input = home()
  const before = structuredClone(input)
  const out = composeProject(input, [{ workerId: 'k1', name: 'Box', index: 1, project: workerProject(), offline: true, repoMap: { hr: 'wr' }, status: { state: 'offline' } }], { runningAgents: 0, loadavg1: 1, cpus: 4 }, undefined)
  const k1w = out.repositories[0].worktrees.find((w) => w.id === 'k1w')
  assert.equal(k1w.serverOffline, true)
  // No pty while offline: clients detach (a session with no pty) and attach again when it is back.
  assert.equal('ptyId' in k1w.sessions[0], false)
  assert.deepEqual(out.homeLoad, { runningAgents: 0, loadavg1: 1, cpus: 4 })
  assert.deepEqual(input, before)
})

test('composeProject with no workers returns the project as is (same object)', () => {
  const p = { ...home(), workers: undefined }
  assert.equal(composeProject(p, [], undefined, undefined), p)
})

test('composeProject skips a worker with no mirror yet and a repo the worker lacks', () => {
  const out = composeProject(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: null, offline: false, repoMap: {}, status: { state: 'connecting' } }], undefined, undefined)
  assert.deepEqual(out.repositories[0].worktrees.map((w) => w.id), ['hmain', 'h1'])
})

test('ownershipIndex maps worker worktrees and sessions to their worker', () => {
  const idx = ownershipIndex(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: workerProject(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }])
  assert.deepEqual(idx.worktrees.get('k1w'), { workerId: 'k1', repoId: 'wr', homeRepoId: 'hr' })
  assert.equal(idx.sessions.get('ks1'), 'k1')
  assert.equal(idx.worktrees.get('kmain').workerId, 'k1')
  assert.equal(idx.worktrees.has('h1'), false)
})

const view = (over) => ({ workerId: 'k1', name: 'Box', index: 1, project: workerProject(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' }, ...over })

test('a worker repo mapped by two home repos shows once, under the first; the index agrees', () => {
  const h = home()
  h.repositories.push({ id: 'hr2', name: 'r2', path: '/h/r2', branchData: {}, worktrees: [] })
  const v = view({ repoMap: { hr: 'wr', hr2: 'wr' } })
  const out = composeProject(h, [v], undefined, undefined)
  assert.equal(out.repositories[0].worktrees.length, 4)
  assert.equal(out.repositories[1].worktrees.length, 0)
  assert.equal(ownershipIndex(h, [v]).worktrees.get('k1w').homeRepoId, 'hr')
})

test('every attached worker has a status; one with no view is connecting', () => {
  const h = home()
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const out = composeProject(h, [view()], undefined, undefined)
  assert.deepEqual(out.workerStatus, { k1: { state: 'connected' }, k2: { state: 'connecting' } })
})

test('two workers: rows follow view order; a session without a pty is unchanged', () => {
  const h = home()
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const p2 = workerProject()
  p2.repositories[0].worktrees[1] = wt('k2w', 'feat-c', { sessions: [session('ks2')] })
  const out = composeProject(h, [view(), view({ workerId: 'k2', name: 'Two', index: 2, project: p2 })], undefined, undefined)
  const rows = out.repositories[0].worktrees
  assert.deepEqual(rows.map((w) => w.id), ['hmain', 'h1', 'kmain', 'k1w', 'k2w'], "k2's main checkout reuses k1's id, so only k1's shows")
  assert.equal('ptyId' in rows.find((w) => w.id === 'k2w').sessions[0], false)
})

test('ownershipIndex keeps an offline view’s project; a null-project view adds nothing', () => {
  const h = home()
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const idx = ownershipIndex(h, [view({ offline: true }), view({ workerId: 'k2', project: null })])
  assert.equal(idx.worktrees.get('k1w').workerId, 'k1')
  assert.equal(idx.worktrees.size, 2)
  assert.equal(idx.sessions.size, 1)
})

test("composeProject drops a worker row whose id, or a session id in it, is one of home's, or another worker's row", () => {
  const h = home()
  h.repositories[0].worktrees[1].sessions = [session('hs1')]
  h.globalSessions = [session('hg')]
  const k1 = workerProject()
  k1.repositories[0].worktrees.push(wt('h1', 'clash-wt'), wt('k1x', 'clash-s', { sessions: [session('hs1')] }), wt('k1g', 'clash-g', { sessions: [session('hg')] }), wt('dup', 'k1-dup'))
  const k2 = workerProject()
  k2.repositories[0].worktrees = [wt('dup', 'k2-dup'), wt('k2w', 'fine')]
  const views = [
    { workerId: 'k1', name: 'Box', index: 1, project: k1, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } },
    { workerId: 'k2', name: 'Two', index: 2, project: k2, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }
  ]
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const rows = composeProject(h, views, undefined, undefined).repositories[0].worktrees
  assert.deepEqual(rows.map((r) => `${r.id}@${r.server?.id ?? 'home'}`), ['hmain@home', 'h1@home', 'kmain@k1', 'k1w@k1', 'dup@k1', 'k2w@k2'])
  const idx = ownershipIndex(h, views)
  assert.equal(idx.worktrees.get('dup').workerId, 'k1', 'the first worker keeps a shared id in the index too')
  assert.deepEqual([...idx.worktrees.keys()].sort(), ['dup', 'k1w', 'k2w', 'kmain'], 'the index has exactly the rows shown')
  assert.equal(idx.sessions.has('hs1'), false, "a worker session with home's session id is not the worker's")
  assert.equal(idx.sessions.has('hg'), false, "nor one with a home Global session's id")
})

test("composeProject keeps worker rows at home's worktree or repository paths, or at another worker row's: rows go by id", () => {
  const h = home()
  const k1 = workerProject()
  k1.repositories[0].worktrees.push(wt('k1h', 'same-as-home', { path: '/w/feat-a' }), wt('k1r', 'same-as-repo', { path: '/h/r' }), wt('k1s', 'shared', { path: '/shared' }))
  const k2 = workerProject()
  k2.repositories[0].worktrees = [wt('k2s', 'shared-too', { path: '/shared' }), wt('k2w', 'fine')]
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const views = [
    { workerId: 'k1', name: 'Box', index: 1, project: k1, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } },
    { workerId: 'k2', name: 'Two', index: 2, project: k2, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }
  ]
  const { project, index } = composeWithIndex(h, views, undefined, undefined)
  const rows = project.repositories[0].worktrees
  assert.deepEqual(rows.map((r) => `${r.id}@${r.server?.id ?? 'home'}`), ['hmain@home', 'h1@home', 'kmain@k1', 'k1w@k1', 'k1h@k1', 'k1r@k1', 'k1s@k1', 'k2s@k2', 'k2w@k2'])
  assert.deepEqual(['k1h', 'k1r', 'k1s', 'k2s'].map((id) => index.worktrees.get(id)?.workerId), ['k1', 'k1', 'k1', 'k2'])
})

test('a session id two workers both report is in the index for neither', () => {
  const h = home()
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const k2 = workerProject()
  k2.repositories[0].worktrees[1] = wt('k2w', 'feat-c', { sessions: [session('ks1'), session('ks2')] })
  const idx = ownershipIndex(h, [view(), view({ workerId: 'k2', name: 'Two', index: 2, project: k2 })])
  assert.equal(idx.sessions.has('ks1'), false)
  assert.equal(idx.sessions.get('ks2'), 'k2')
  assert.deepEqual([...idx.worktrees.keys()].sort(), ['k1w', 'k2w', 'kmain'])
})

test('the index follows the overlay: a worker repo mapped by two home repos is under the first home repo, whatever the map order', () => {
  const h = home()
  h.repositories.push({ id: 'hr2', name: 'r2', path: '/h/r2', branchData: {}, worktrees: [] })
  const idx = ownershipIndex(h, [view({ repoMap: { hr2: 'wr', hr: 'wr' } })])
  assert.equal(idx.worktrees.get('k1w').homeRepoId, 'hr')
})

test('composeWithIndex gives the published project and its index together; no workers: an empty index', () => {
  const { project, index } = composeWithIndex(home(), [view()], undefined, undefined)
  assert.deepEqual(project, composeProject(home(), [view()], undefined, undefined))
  assert.equal(index.sessions.get('ks1'), 'k1')
  const none = composeWithIndex({ ...home(), workers: undefined }, [view()], undefined, undefined)
  assert.deepEqual([none.index.worktrees.size, none.index.sessions.size], [0, 0])
})

test('composeProject sets homeLabels when given; undefined: no key', () => {
  const labels = { detected: ['macos', 'arch:arm64'], custom: ['gpu'] }
  assert.deepEqual(composeProject(home(), [view()], undefined, labels).homeLabels, labels)
  assert.equal(Object.hasOwn(composeProject(home(), [view()], undefined, undefined), 'homeLabels'), false)
})

test("2c-2a: a worker row carries its worker's clone path (serverRepoPath); home's rows have none", () => {
  const out = composeProject(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: workerProject(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  const rows = out.repositories[0].worktrees
  assert.equal(rows.find((w) => w.id === 'k1w').serverRepoPath, '/k/r')
  assert.equal('serverRepoPath' in rows[1], false)
})

test("2c-2b: a worker's main checkout is a row of its own: server, serverRepoPath, indexed; home's main is untouched", () => {
  const { project, index } = composeWithIndex(home(), [{ workerId: 'k1', name: 'mac-mini', index: 1, project: workerProject(), offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  const rows = project.repositories[0].worktrees
  const main = rows.find((w) => w.id === 'kmain')
  assert.ok(main, "the worker's main checkout is shown")
  assert.equal(main.isMain, true)
  assert.deepEqual(main.server, { id: 'k1', name: 'mac-mini' })
  assert.equal(main.path, '/k/r')
  assert.equal(main.serverRepoPath, '/k/r')
  assert.deepEqual(index.worktrees.get('kmain'), { workerId: 'k1', repoId: 'wr', homeRepoId: 'hr' })
  assert.equal(rows.filter((w) => w.isMain && !w.server).length, 1, "home's own main checkout is still the one without a server")
  assert.equal(rows.find((w) => w.id === 'hmain').path, '/w/main')
})

test("same path: a worker whose clone is at home's clone path shows its main checkout and its rows, all indexed", () => {
  // A second Mac with the same user name and folder layout
  const k = workerProject()
  k.repositories[0].path = '/h/r'
  k.repositories[0].worktrees[0].path = '/h/r'
  k.repositories[0].worktrees[1].path = '/w/feat-a' // the same path as home's h1
  const { project, index } = composeWithIndex(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: k, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  const rows = project.repositories[0].worktrees
  assert.deepEqual(rows.map((w) => `${w.id}@${w.server?.id ?? 'home'}:${w.path}`), ['hmain@home:/w/main', 'h1@home:/w/feat-a', 'kmain@k1:/h/r', 'k1w@k1:/w/feat-a'])
  assert.equal(rows.find((w) => w.id === 'kmain').serverRepoPath, '/h/r')
  assert.deepEqual(index.worktrees.get('kmain'), { workerId: 'k1', repoId: 'wr', homeRepoId: 'hr' })
  assert.equal(index.worktrees.get('k1w')?.workerId, 'k1')
  // Id clashes are still refused
  const clash = workerProject()
  clash.repositories[0].worktrees[1].id = 'h1'
  const again = composeWithIndex(home(), [{ workerId: 'k1', name: 'Box', index: 1, project: clash, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }], undefined, undefined)
  assert.deepEqual(again.project.repositories[0].worktrees.map((w) => `${w.id}@${w.server?.id ?? 'home'}`), ['hmain@home', 'h1@home', 'kmain@k1'])
})

test("F1: legacyPathView drops worker rows at home's paths or another worker row's (first shown wins); keeps the rest and home's untouched", async () => {
  const { legacyPathView, legacyHiddenRows } = await import('../server/src/workers/overlay.ts')
  const h = home()
  const k1 = workerProject()
  k1.repositories[0].worktrees.push(wt('k1h', 'same-as-home', { path: '/w/feat-a' }), wt('k1r', 'same-as-repo', { path: '/h/r' }), wt('k1s', 'shared', { path: '/shared' }))
  const k2 = workerProject()
  k2.repositories[0].worktrees = [wt('k2s', 'shared-too', { path: '/shared' }), wt('k2w', 'fine')]
  h.workers.push({ id: 'k2', url: 'ws://y', name: 'Two', accepting: true })
  const views = [
    { workerId: 'k1', name: 'Box', index: 1, project: k1, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } },
    { workerId: 'k2', name: 'Two', index: 2, project: k2, offline: false, repoMap: { hr: 'wr' }, status: { state: 'connected' } }
  ]
  const full = composeProject(h, views, undefined, undefined)
  const before = structuredClone(full)
  const legacy = legacyPathView(full)
  assert.deepEqual(legacy.repositories[0].worktrees.map((r) => `${r.id}@${r.server?.id ?? 'home'}`), ['hmain@home', 'h1@home', 'kmain@k1', 'k1w@k1', 'k1s@k1', 'k2w@k2'])
  assert.deepEqual(full, before, 'the full view is not changed')
  assert.deepEqual([...legacyHiddenRows(full)].sort(), ['k1h', 'k1r', 'k2s'])
  // Nothing to hide: the same object
  const plain = composeProject(home(), [views[0]].map((v) => ({ ...v, project: workerProject() })), undefined, undefined)
  assert.equal(legacyPathView(plain), plain)
  const noWorkers = home()
  delete noWorkers.workers
  assert.equal(legacyPathView(noWorkers), noWorkers)
})

test('F1: legacyAttentionView drops the entries of hidden rows only', async () => {
  const { legacyAttentionView } = await import('../server/src/workers/overlay.ts')
  const e = (projectId, worktreeId, sessionId) => ({ projectId, worktreeId, sessionId, title: sessionId, status: 'attention', since: 1, projectName: 'P' })
  const topic = { entries: [e('hp', 'k1h', 'a'), e('hp', 'h1', 'b'), e('hp', null, 'g'), e('other', 'k1h', 'c')] }
  const out = legacyAttentionView(topic, new Map([['hp', new Set(['k1h'])]]))
  assert.deepEqual(out.entries.map((x) => x.sessionId), ['b', 'g', 'c'])
  assert.equal(legacyAttentionView(topic, new Map()), topic, 'nothing hidden: the same object')
})
