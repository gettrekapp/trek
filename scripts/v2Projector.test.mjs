// scripts/v2Projector.test.mjs — a v2 project snapshot as the legacy store slice, and back to v2 ids.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LEGACY_STATUS,
  V2_GLOBAL_WORKTREE_ID,
  legacyOrderKeys,
  legacyStatus,
  projectV2,
  reconcileView,
  shareSlice,
  v2WorktreeOrder
} from '../src/renderer/src/v2/projector.ts'
import { terminalTargets } from '../src/renderer/src/v2/terminalSync.ts'
import { importProjectFile } from '../src/shared/model/importProject.ts'
import { DEFAULT_WORKTREE_TAGS } from '../src/shared/types.ts'
import { primaryWorktreeId } from '../src/shared/repositories.ts'

const claude = { provider: 'claude' }

function session(id, extra = {}) {
  return { id, agentSessionId: id, title: `T ${id}`, llm: claude, queue: [], status: 'idle', ...extra }
}

function fixture() {
  return {
    id: 'proj',
    name: 'Shop',
    settings: {
      audioAlerts: true,
      sessionSystemPrompt: 'be brief',
      worktreeTags: [{ id: 'wip', name: 'WIP', color: '#ffffff' }],
      worktreeOrder: ['r1 /r/one-feat', 'r1 /r/one', 'r2 /r/two']
    },
    repositories: [
      {
        id: 'r1',
        name: 'one',
        path: '/r/one',
        linkedDirs: ['.trek'],
        branchData: {
          feat: { note: 'n', tag: 'wip', customTags: ['hot'], ticket: 'TOW-1', pr: 'https://github.com/o/r/pull/7', env: 'A=1' },
          main: { customTags: [] }
        },
        worktrees: [
          {
            id: 'w-main',
            name: 'one',
            path: '/r/one',
            branch: 'main',
            head: 'aaa',
            isMain: true,
            dirty: false,
            ahead: 0,
            behind: 2,
            loaded: true,
            sessions: [
              session('s1', { ptyId: 'p1', status: 'working', queue: ['next'] }),
              session('s2', { status: 'idle' }),
              session('s3', { status: 'exited', exitCode: 1, systemPrompt: 'sp', sessionTypeId: 'review' })
            ]
          },
          {
            id: 'w-feat',
            name: 'feat',
            path: '/r/one-feat',
            branch: 'feat',
            isMain: false,
            loaded: false,
            sessions: [session('s4', { queue: ['a', 'b'] })]
          },
          {
            id: 'w-gone',
            name: 'gone',
            path: '/r/one-gone',
            branch: 'gone',
            isMain: false,
            missing: true,
            loaded: false,
            sessions: [session('s5', { agentSessionId: undefined, llm: { provider: 'codex' } })]
          }
        ]
      },
      {
        id: 'r2',
        name: 'two',
        path: '/r/two',
        branchData: {},
        worktrees: [{ id: 'w2-main', name: 'two', path: '/r/two', isMain: true, loaded: false, sessions: [] }]
      }
    ],
    globalSessions: [session('g1', { ptyId: 'pg', status: 'attention' }), session('g2', { agentSessionId: undefined })]
  }
}

test('the main checkout is the primary tab; a loaded one has live terminals in tab order', () => {
  const { slice, ids } = projectV2(fixture())
  const main = '__primary__:r1'
  assert.deepEqual(slice.loadedWorktrees, { [main]: true })
  assert.deepEqual(slice.terminalOrder[main], ['s1', 's2', 's3'])
  assert.deepEqual(slice.terminals.s1, { id: 's1', worktreeId: main, title: 'T s1', sessionId: 's1', status: 'working', llm: claude })
  assert.deepEqual(slice.terminals.s3, {
    id: 's3', worktreeId: main, title: 'T s3', sessionId: 's3', status: 'exited', systemPrompt: 'sp', sessionTypeId: 'review', llm: claude
  })
  assert.equal(slice.project.repositories[0].primaryTerminals, undefined)
  assert.deepEqual(ids.worktrees[main], { repoId: 'r1', worktreeId: 'w-main' })
  assert.deepEqual(ids.sessions.s1, { sessionId: 's1', repoId: 'r1', worktreeId: 'w-main', ptyId: 'p1' })
  assert.deepEqual(ids.sessions.s2, { sessionId: 's2', repoId: 'r1', worktreeId: 'w-main', ptyId: null })
})

test('a linked worktree is an instance; unloaded, its sessions are the dormant list', () => {
  const { slice, ids } = projectV2(fixture())
  const [feat, gone] = slice.project.repositories[0].worktrees
  assert.deepEqual(feat, {
    id: 'w-feat',
    name: 'feat',
    path: '/r/one-feat',
    branch: 'feat',
    terminals: [{ title: 'T s4', sessionId: 's4', queue: ['a', 'b'], llm: claude }]
  })
  assert.equal(slice.terminals.s4, undefined)
  assert.equal(slice.terminalOrder['w-feat'], undefined)
  assert.equal(slice.terminalQueues.s4, undefined)
  assert.equal(ids.sessions.s4, undefined)
  assert.deepEqual(ids.worktrees['w-feat'], { repoId: 'r1', worktreeId: 'w-feat' })
  // A Codex session whose id is not known yet is saved under its v2 id.
  assert.deepEqual(gone.terminals, [{ title: 'T s5', sessionId: 's5', llm: { provider: 'codex' } }])
})

test('git rows: one host key per repository, status fields only when known, missing as prunable', () => {
  const { slice } = projectV2(fixture())
  assert.deepEqual(Object.keys(slice.hostWorktrees), ['r1 local', 'r2 local'])
  assert.deepEqual(slice.hostWorktrees['r1 local'], [
    { worktreeId: 'w-main', path: '/r/one', repoId: 'r1', isMain: true, branch: 'main', head: 'aaa', dirty: false, ahead: 0, behind: 2 },
    { worktreeId: 'w-feat', path: '/r/one-feat', repoId: 'r1', isMain: false, branch: 'feat' },
    { worktreeId: 'w-gone', path: '/r/one-gone', repoId: 'r1', isMain: false, branch: 'gone', prunable: true }
  ])
  assert.deepEqual(slice.hostWorktrees['r2 local'], [{ worktreeId: 'w2-main', path: '/r/two', repoId: 'r2', isMain: true }])
})

test('sessions with and without a pty, queues, and the pending agent id', () => {
  const { slice } = projectV2(fixture())
  assert.equal(slice.terminals.s1.status, 'working')
  assert.equal(slice.terminals.s2.status, 'exited') // idle but no pty: not running, offer Restart
  assert.deepEqual(slice.terminalQueues, { s1: ['next'] })
  assert.equal(slice.terminals.g2.sessionPending, true)
  assert.equal(slice.terminals.g2.sessionId, 'g2')
  assert.equal(slice.terminals.s1.sessionPending, undefined)
})

test('status mapping table', () => {
  assert.deepEqual(LEGACY_STATUS, {
    working: 'working', attention: 'attention', done: 'done', complete: 'complete', idle: 'idle', exited: 'exited'
  })
  for (const status of Object.keys(LEGACY_STATUS)) {
    assert.equal(legacyStatus(session('x', { status, ptyId: 'p' })), LEGACY_STATUS[status], status)
    assert.equal(legacyStatus(session('x', { status })), 'exited', `${status} without a pty`)
  }
})

test('global sessions are terminals under the global id, and the saved tab list', () => {
  const { slice, ids } = projectV2(fixture())
  assert.equal(V2_GLOBAL_WORKTREE_ID, '__global__')
  assert.deepEqual(slice.terminalOrder.__global__, ['g1', 'g2'])
  assert.equal(slice.terminals.g1.worktreeId, '__global__')
  assert.equal(slice.terminals.g1.status, 'attention')
  assert.deepEqual(slice.project.globalSessions, [
    { sessionId: 'g1', title: 'T g1', llm: claude },
    { sessionId: 'g2', title: 'T g2', llm: claude }
  ])
  assert.deepEqual(ids.sessions.g1, { sessionId: 'g1', repoId: null, worktreeId: null, ptyId: 'pg' })
  assert.equal(slice.loadedWorktrees.__global__, undefined)
})

test('branch data becomes the six legacy maps; empty values are left out', () => {
  const [one, two] = projectV2(fixture()).slice.project.repositories
  assert.deepEqual(one.branchNotes, { feat: 'n' })
  assert.deepEqual(one.branchTags, { feat: 'wip' })
  assert.deepEqual(one.branchCustomTags, { feat: ['hot'] })
  assert.deepEqual(one.branchTickets, { feat: 'TOW-1' })
  assert.deepEqual(one.branchPullRequests, { feat: 'https://github.com/o/r/pull/7' })
  // The .env is the env plugin's branch setting since plugins E3 (made from `env` on a server before E2).
  assert.equal('branchEnvVars' in one, false)
  assert.deepEqual(one.branchPluginSettings, { feat: { env: { env: 'A=1' } } })
  assert.deepEqual(one.branchPrWatches, {})
  assert.deepEqual(one.worktreePrNotices, {})
  assert.deepEqual(one.linkedDirs, ['.trek'])
  assert.deepEqual(two.branchNotes, {})
  assert.equal(two.linkedDirs, undefined)
  assert.equal('serverPaths' in one, false)
})

test("the plugins' settings (plugins E3): the repository's and each branch's; the env plugin's made from the old fields on a server before plugins E2", () => {
  const p = fixture()
  // Before E2: only the old fields (the .env is fixture()'s branchData.feat.env).
  p.repositories[0].environments = { enabled: true, cpu: 3 }
  p.repositories[0].pluginSettings = { other: { on: true } }
  // E2 on: both, kept in step by the server; the plugin's own entry counts.
  p.repositories[1].environments = { enabled: true }
  p.repositories[1].pluginSettings = { env: { enabled: false } }
  const [one, two] = projectV2(p).slice.project.repositories
  assert.deepEqual(one.pluginSettings, { other: { on: true }, env: { enabled: true, cpu: 3 } })
  assert.deepEqual(one.branchPluginSettings, { feat: { env: { env: 'A=1' } } })
  assert.deepEqual(two.pluginSettings, { env: { enabled: false } })
  assert.equal(two.branchPluginSettings, undefined)
})

test("the plugins' settings are projected as the server keeps them (plugins E3): a plugin-only key kept, no entry filled with {}", () => {
  const p = fixture()
  // A later plugin version's key, which the old fields cannot hold, came in by a move or an import.
  p.repositories[0].environments = { enabled: true, cpu: 2 }
  p.repositories[0].pluginSettings = { env: { enabled: true, cpu: 2, future: 'x' }, other: { on: true, deep: 'y' } }
  p.repositories[0].branchData.feat.pluginSettings = { env: { env: 'A=1', later: true } }
  const [one, two] = projectV2(p).slice.project.repositories
  assert.deepEqual(one.pluginSettings, { env: { enabled: true, cpu: 2, future: 'x' }, other: { on: true, deep: 'y' } })
  assert.deepEqual(one.branchPluginSettings, { feat: { env: { env: 'A=1', later: true } } })
  // Neither the old fields nor the plugin's: no map, no `{}` entry.
  assert.equal('pluginSettings' in two, false)
  assert.equal('branchPluginSettings' in two, false)
  const bare = fixture()
  bare.repositories[0].branchData.feat.env = ''
  bare.repositories[0].environments = { extra: 1 }
  const [b] = projectV2(bare).slice.project.repositories
  assert.equal('pluginSettings' in b, false, 'an old object with none of its fields is no entry')
  assert.equal('branchPluginSettings' in b, false, 'an empty .env is no entry')
})

test("a branch's .env the plugin's copy lacks (over its 100 000 characters, kept only in the old field) is shown from the old field (plugins E3)", () => {
  const p = fixture()
  const big = 'A=' + 'x'.repeat(100_001)
  p.repositories[0].pluginSettings = { env: { enabled: true } }
  p.repositories[0].environments = { enabled: true }
  p.repositories[0].branchData.feat.env = big
  p.repositories[0].branchData.main = { env: big, pluginSettings: { env: { later: 1 }, other: { on: true } } }
  const [one] = projectV2(p).slice.project.repositories
  assert.deepEqual(one.branchPluginSettings.feat, { env: { env: big } })
  assert.deepEqual(one.branchPluginSettings.main, { env: { later: 1, env: big }, other: { on: true } })
})

test("on a server before plugins E2 (envLegacy) the env plugin's values are the old fields the server goes by: a stale copy (a rollback, a move, an import) is not shown", () => {
  const p = fixture()
  p.repositories[0].pluginSettings = { env: { enabled: true, cpu: 2 }, other: { on: true } }
  p.repositories[0].environments = { enabled: false, cpu: 8 }
  // feat keeps its .env (A=1) in the old field; main has only a stale copy.
  p.repositories[0].branchData.feat.pluginSettings = { env: { env: 'STALE=2', later: true }, other: { x: 1 } }
  p.repositories[0].branchData.main = { pluginSettings: { env: { env: 'STALE=1' } } }
  p.repositories[1].pluginSettings = { env: { enabled: true } }
  const [one, two] = projectV2(p, { envLegacy: true }).slice.project.repositories
  assert.deepEqual(one.pluginSettings, { env: { enabled: false, cpu: 8 }, other: { on: true } })
  assert.deepEqual(one.branchPluginSettings, { feat: { env: { env: 'A=1' }, other: { x: 1 } } })
  assert.equal('pluginSettings' in two, false, 'no old field: no entry')
  // From E2 on, the plugin's own copy counts.
  const [e2] = projectV2(p).slice.project.repositories
  assert.deepEqual(e2.pluginSettings.env, { enabled: true, cpu: 2 })
  assert.deepEqual(e2.branchPluginSettings.main, { env: { env: 'STALE=1' } })
})

test("a watched PR (5c-1): the branch's watch, and its worktree's notice by the worktree's id", () => {
  const p = fixture()
  const repo = p.repositories[0]
  repo.branchData.feat.prWatch = { seen: { checks: 'a none', conflict: false } }
  const feat = repo.worktrees.find((w) => w.branch === 'feat')
  feat.prNotice = { title: 'PR #7', text: 'Merged — no agent session to send it to', url: 'https://github.com/o/r/pull/7', at: 1 }
  const [one] = projectV2(p).slice.project.repositories
  assert.deepEqual(one.branchPrWatches, { feat: true })
  assert.deepEqual(one.worktreePrNotices, { 'w-feat': 'Merged — no agent session to send it to' })
})

test('a missing worktree on the same branch keeps its own PR notice; the live one is not overridden (5c-1)', () => {
  const p = fixture()
  const repo = p.repositories[0]
  const gone = repo.worktrees.find((w) => w.id === 'w-gone')
  gone.branch = 'feat'
  gone.prNotice = { title: 'PR #7', text: 'old', url: 'https://github.com/o/r/pull/7', at: 1 }
  const feat = repo.worktrees.find((w) => w.id === 'w-feat')
  const order = [gone, feat]
  repo.worktrees = repo.worktrees.filter((w) => !order.includes(w)).concat(order.reverse())
  // The live worktree listed first, the missing one after it: a branch key would let the missing one win.
  feat.prNotice = { title: 'PR #7', text: 'live', url: 'https://github.com/o/r/pull/7', at: 2 }
  const { slice, ids } = projectV2(p)
  const [one] = slice.project.repositories
  assert.deepEqual(one.worktreePrNotices, { 'w-feat': 'live', 'w-gone': 'old' })
  // Each row's × names its own worktree.
  assert.equal(ids.legacyByWorktree['w-feat'], 'w-feat')
  assert.equal(ids.legacyByWorktree['w-gone'], 'w-gone')
})

test("a worktree's review draft (5c-2) is projected by the worktree's id", () => {
  const p = fixture()
  const feat = p.repositories[0].worktrees.find((w) => w.id === 'w-feat')
  const review = { revision: 3, comments: [{ id: 'c1', source: { kind: 'branch' }, path: 'a.txt', side: 'new', line: 1, lineText: 'x', body: 'y', at: 1 }] }
  feat.review = review
  const [one, two] = projectV2(p).slice.project.repositories
  assert.deepEqual(one.worktreeReviews, { 'w-feat': review })
  assert.deepEqual(two.worktreeReviews, {})
})

test('settings spread into the project file; no servers', () => {
  const { project } = projectV2(fixture()).slice
  assert.equal(project.version, 3)
  assert.equal(project.name, 'Shop')
  assert.equal(project.audioAlerts, true)
  assert.equal(project.sessionSystemPrompt, 'be brief')
  assert.deepEqual(project.worktreeTags, [{ id: 'wip', name: 'WIP', color: '#ffffff' }])
  assert.equal(project.servers, undefined)
  // A stray legacy remote field in the settings never reaches the project file.
  const stray = fixture()
  stray.settings = { ...stray.settings, servers: [{ id: 'x', url: 'ws://x' }], serverPaths: { x: '/x' } }
  const strayFile = projectV2(stray).slice.project
  assert.equal('servers' in strayFile, false)
  assert.equal('serverPaths' in strayFile, false)
  const bare = fixture()
  bare.settings = {}
  const plain = projectV2(bare).slice.project
  assert.deepEqual(plain.worktreeTags, DEFAULT_WORKTREE_TAGS)
  assert.equal('worktreeOrder' in plain, false)
})

test("the saved order: path entries become the rows' id keys, home's row when several share the path; id entries stay", () => {
  const p = fixture()
  p.repositories[0].worktrees.push({ id: 'k-main', name: 'one', path: '/r/one', branch: 'main', isMain: true, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [] })
  p.settings.worktreeOrder = ['r1 /r/one-feat', 'r1 /r/one', 'r2 id:w2-main', 'r1 /nowhere', 'nospace']
  const { slice, orderMigrated } = projectV2(p)
  assert.deepEqual(slice.project.worktreeOrder, ['id:w-feat', 'id:w-main', 'id:w2-main'], "/r/one is home's main row, not the worker's")
  assert.equal(orderMigrated, true)
})

test("the write-back: a shared path's legacy entry goes to home's row, even with the worker's row listed first", () => {
  const p = fixture()
  p.repositories[0].worktrees.unshift({ id: 'k-main', name: 'one', path: '/r/one', branch: 'main', isMain: true, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [] })
  p.settings.worktreeOrder = ['r1 /r/one']
  const { slice, orderWriteBack } = projectV2(p)
  assert.deepEqual(slice.project.worktreeOrder, ['id:w-main'])
  assert.deepEqual(orderWriteBack, ['r1 id:w-main'])
})

const withWorker = (p) => ({ ...p, workers: [{ id: 'k1', url: 'ws://k', name: 'Box', accepting: true }] })

test('the write-back keeps, unchanged, every entry it cannot match (a worker not connected yet), in its place', () => {
  const p = withWorker(fixture())
  p.settings.worktreeOrder = ['r1 /worker/only', 'r1 /r/one-feat', 'r1 id:k-later', 'nospace', 'r9 /r/one', 'r1 /r/one']
  const { slice, orderMigrated, orderWriteBack } = projectV2(p)
  assert.equal(orderMigrated, true)
  assert.deepEqual(orderWriteBack, ['r1 /worker/only', 'r1 id:w-feat', 'r1 id:k-later', 'nospace', 'r9 /r/one', 'r1 id:w-main'])
  // The Sidebar ranks only what maps; an id entry for a row not listed now ranks nothing.
  assert.deepEqual(slice.project.worktreeOrder, ['id:w-feat', 'id:k-later', 'id:w-main'])
  // A path entry that maps to a row already placed by an id entry is not written twice.
  const dup = withWorker(fixture())
  dup.settings.worktreeOrder = ['r1 id:w-feat', 'r1 /r/one-feat', 'r1 /gone']
  assert.deepEqual(projectV2(dup).orderWriteBack, ['r1 id:w-feat', 'r1 /gone'])
})

test("F4: with no worker attached, every row is home's: an id entry no row has is gone (written back and dragged without it); path entries are kept", () => {
  const p = fixture()
  p.settings.worktreeOrder = ['r1 /worker/only', 'r1 /r/one-feat', 'r1 id:k-later', 'r9 id:gone', 'r1 id:w-main']
  const { slice, orderWriteBack, ids } = projectV2(p)
  assert.deepEqual(orderWriteBack, ['r1 /worker/only', 'r1 id:w-feat', 'r1 id:w-main'])
  assert.deepEqual(ids.serverOrder, orderWriteBack, 'a drag merges into the pruned order')
  assert.deepEqual(slice.project.worktreeOrder, ['id:w-feat', 'id:w-main'])
  // Ids alone (nothing to migrate): no write-back of its own, but the drag's base is pruned
  const only = fixture()
  only.settings.worktreeOrder = ['r1 id:w-feat', 'r1 id:k-later']
  const again = projectV2(only)
  assert.equal(again.orderWriteBack, null)
  assert.deepEqual(again.ids.serverOrder, ['r1 id:w-feat'])
  // An empty workers list is no worker
  const empty = { ...fixture(), workers: [] }
  empty.settings.worktreeOrder = ['r1 id:k-later', 'r1 id:w-main']
  assert.deepEqual(projectV2(empty).ids.serverOrder, ['r1 id:w-main'])
})

test('F4: legacyOrderKeys prunes unknown ids only when told every row is known', () => {
  const p = fixture()
  assert.deepEqual(legacyOrderKeys(['r1 id:x', 'r1 id:w-feat'], p.repositories).written, ['r1 id:x', 'r1 id:w-feat'])
  assert.deepEqual(legacyOrderKeys(['r1 id:x', 'r1 id:w-feat'], p.repositories, { pruneUnknownIds: true }), { keys: ['id:w-feat'], migrated: false, written: ['r1 id:w-feat'] })
})

test("ids.serverOrder: the server's order for a drag to merge into, path entries that named rows in the id form, the rest as they are", () => {
  const p = withWorker(fixture())
  p.settings.worktreeOrder = ['r1 /worker/only', 'r1 /r/one-feat', 'r1 id:k-later', 'r1 id:w-main']
  assert.deepEqual(projectV2(p).ids.serverOrder, ['r1 /worker/only', 'r1 id:w-feat', 'r1 id:k-later', 'r1 id:w-main'])
  const ids = withWorker(fixture())
  ids.settings.worktreeOrder = ['r1 id:w-feat', 'r1 id:k-later']
  assert.deepEqual(projectV2(ids).ids.serverOrder, ['r1 id:w-feat', 'r1 id:k-later'], 'not migrated: as it is')
  const bare = fixture()
  delete bare.settings.worktreeOrder
  assert.equal(projectV2(bare).ids.serverOrder, undefined)
})

test('an order of id entries only is not migrated; no order, no key', () => {
  const p = fixture()
  p.settings.worktreeOrder = ['r1 id:w-feat', 'r1 id:w-main']
  const { slice, orderMigrated, orderWriteBack } = projectV2(p)
  assert.deepEqual(slice.project.worktreeOrder, ['id:w-feat', 'id:w-main'])
  assert.equal(orderMigrated, false)
  assert.equal(orderWriteBack, null)
  const bare = fixture()
  delete bare.settings.worktreeOrder
  const plain = projectV2(bare)
  assert.equal('worktreeOrder' in plain.slice.project, false)
  assert.equal(plain.orderMigrated, false)
  // A path entry that matches no row is no reason to write
  const stale = fixture()
  stale.settings.worktreeOrder = ['r1 /nowhere', 'r1 id:w-feat']
  assert.equal(projectV2(stale).orderMigrated, false)
  assert.equal(projectV2(stale).orderWriteBack, null)
})

test('legacyOrderKeys: each entry once, in order', () => {
  const p = fixture()
  assert.deepEqual(legacyOrderKeys(['r1 id:w-feat', 'r1 /r/one-feat', 'r1 /r/one'], p.repositories), {
    keys: ['id:w-feat', 'id:w-main'],
    migrated: true,
    written: ['r1 id:w-feat', 'r1 id:w-main']
  })
  assert.deepEqual(legacyOrderKeys(undefined, p.repositories), { keys: [], migrated: false, written: [] })
})

test("v2WorktreeOrder: the Sidebar's id keys back to the id form; unknown and old keys are dropped", () => {
  const { ids } = projectV2(fixture())
  assert.deepEqual(v2WorktreeOrder(['id:w2-main', 'id:w-feat', 'id:nope', 'local /r/one', 'id:w-main'], ids), ['r2 id:w2-main', 'r1 id:w-feat', 'r1 id:w-main'])
})

test('an imported legacy file projects back to its own branch data and order', () => {
  let n = 0
  const file = {
    version: 3,
    name: 'P',
    worktreeOrder: ['local /r/api-x', 'local /r/api'],
    repositories: [
      {
        id: 'api',
        name: 'api',
        path: '/r/api',
        branchNotes: { x: 'note' },
        branchTags: { x: 'In Review' },
        worktrees: [{ id: 'wx', name: 'x', path: '/r/api-x', branch: 'x', terminals: [{ title: 'A', sessionId: 'old' }] }]
      }
    ]
  }
  const [{ project }] = importProjectFile(file, () => `id${++n}`).projects
  const { slice } = projectV2(project)
  const [repo] = slice.project.repositories
  assert.deepEqual(repo.branchNotes, { x: 'note' })
  assert.deepEqual(repo.branchTags, { x: 'In Review' })
  const idAt = (path) => project.repositories[0].worktrees.find((w) => w.path === path).id
  assert.deepEqual(slice.project.worktreeOrder, [`id:${idAt('/r/api-x')}`, `id:${idAt('/r/api')}`])
  assert.equal(projectV2(project).orderMigrated, true, 'a legacy import is written back in the id form on first open')
  assert.deepEqual(repo.worktrees[0].terminals, [{ title: 'A', sessionId: 'old', llm: claude }])
})

test('reconcileView keeps a selection that still exists, with the same object', () => {
  const projection = projectV2(fixture())
  const selected = { worktreeId: 'w-feat', path: '/r/one-feat', repoId: 'r1' }
  const view = reconcileView({ activeWorktreeId: null, selected, activeTerminal: {} }, projection)
  assert.equal(view.selected, selected)
  assert.equal(view.activeWorktreeId, 'w-feat')
})

test("reconcileView: a primary instance id becomes home's main row id; the repository is stamped", () => {
  const view = reconcileView({ activeWorktreeId: null, selected: { worktreeId: '__primary__:r2' }, activeTerminal: {} }, projectV2(fixture()))
  assert.deepEqual(view.selected, { worktreeId: 'w2-main', path: '/r/two', repoId: 'r2' })
  assert.equal(view.activeWorktreeId, '__primary__:r2')
})

const workerMainAtHomePath = () => {
  const p = fixture()
  // Listed before home's main: a lookup by path would find the worker's row first.
  p.repositories[0].worktrees.unshift({ id: 'k-main', name: 'one', path: '/r/one', branch: 'main', isMain: true, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [] })
  return p
}

test("reconcileView: a worker's main row at home's main path stays selected as the worker's", () => {
  const selected = { worktreeId: 'k-main', path: '/r/one', repoId: 'r1', serverId: 'w1' }
  const view = reconcileView({ activeWorktreeId: 'k-main', selected, activeTerminal: {} }, projectV2(workerMainAtHomePath()))
  assert.equal(view.selected, selected)
  assert.equal(view.activeWorktreeId, 'k-main')
})

test("reconcileView: home's main checkout stays home's when a worker's main checkout has the same path", () => {
  const selected = { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' }
  const view = reconcileView({ activeWorktreeId: '__primary__:r1', selected, activeTerminal: {} }, projectV2(workerMainAtHomePath()))
  assert.equal(view.selected, selected)
  assert.equal(view.activeWorktreeId, '__primary__:r1')
  // Selected by its primary instance id: home's main row too.
  const byPrimary = reconcileView({ activeWorktreeId: null, selected: { worktreeId: '__primary__:r1', repoId: 'r1' }, activeTerminal: {} }, projectV2(workerMainAtHomePath()))
  assert.deepEqual(byPrimary.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  assert.equal(byPrimary.activeWorktreeId, '__primary__:r1')
})

test("reconcileView: a gone id is found again by its path hint (a re-imported project), home's row first", () => {
  const p = fixture()
  p.repositories[0].worktrees.unshift({ id: 'k-feat', name: 'feat', path: '/r/one-feat', branch: 'feat-b', isMain: false, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [] })
  const view = reconcileView({ activeWorktreeId: 'old', selected: { worktreeId: 'old', path: '/r/one-feat', repoId: 'r1' }, activeTerminal: {} }, projectV2(p))
  assert.deepEqual(view.selected, { worktreeId: 'w-feat', path: '/r/one-feat', repoId: 'r1' })
  assert.equal(view.activeWorktreeId, 'w-feat')
  // Home's main checkout, too, when a worker's main checkout shares its path.
  const main = reconcileView({ activeWorktreeId: 'old', selected: { worktreeId: 'old', path: '/r/one', repoId: 'r1' }, activeTerminal: {} }, projectV2(workerMainAtHomePath()))
  assert.deepEqual(main.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  assert.equal(main.activeWorktreeId, '__primary__:r1')
})

test("reconcileView: the path hint finds a row on the selected row's own server only; else its repository's main checkout", () => {
  const withTwin = () => {
    const p = fixture()
    p.repositories[0].worktrees.unshift({ id: 'k-feat', name: 'feat', path: '/r/one-feat', branch: 'feat-b', isMain: false, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [] })
    return p
  }
  // Home's worktree is removed while a worker has a twin at its path: the main checkout, not the twin.
  const homeGone = withTwin()
  homeGone.repositories[0].worktrees = homeGone.repositories[0].worktrees.filter((w) => w.id !== 'w-feat')
  const view = reconcileView({ activeWorktreeId: 'w-feat', selected: { worktreeId: 'w-feat', path: '/r/one-feat', repoId: 'r1' }, activeTerminal: {} }, projectV2(homeGone))
  assert.deepEqual(view.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  assert.equal(view.activeWorktreeId, '__primary__:r1')
  // The worker's row is removed while home's stays at that path: the main checkout, not home's row.
  const workerGone = fixture()
  const kept = reconcileView({ activeWorktreeId: 'k-feat', selected: { worktreeId: 'k-feat', path: '/r/one-feat', repoId: 'r1', serverId: 'w1' }, activeTerminal: {} }, projectV2(workerGone))
  assert.deepEqual(kept.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  // A worker's row still listed keeps its server on the selection; its id gone, the hint finds its own server's row.
  const listed = reconcileView({ activeWorktreeId: 'k-feat', selected: { worktreeId: 'k-feat', path: '/r/one-feat', repoId: 'r1' }, activeTerminal: {} }, projectV2(withTwin()))
  assert.deepEqual(listed.selected, { worktreeId: 'k-feat', path: '/r/one-feat', repoId: 'r1', serverId: 'w1' })
  const again = reconcileView({ activeWorktreeId: 'old', selected: { worktreeId: 'old', path: '/r/one-feat', repoId: 'r1', serverId: 'w1' }, activeTerminal: {} }, projectV2(withTwin()))
  assert.deepEqual(again.selected, { worktreeId: 'k-feat', path: '/r/one-feat', repoId: 'r1', serverId: 'w1' })
  assert.equal(again.activeWorktreeId, 'k-feat')
})

test('reconcileView falls back to the first main checkout and fixes active tabs', () => {
  const projection = projectV2(fixture())
  const view = reconcileView(
    {
      activeWorktreeId: 'gone',
      selected: { worktreeId: 'gone', path: '/elsewhere' },
      activeTerminal: { '__primary__:r1': 's2', __global__: 'closed', 'w-feat': 's4' }
    },
    projection
  )
  assert.deepEqual(view.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  assert.equal(view.activeWorktreeId, '__primary__:r1')
  assert.deepEqual(view.activeTerminal, { '__primary__:r1': 's2', __global__: 'g2' })
})

test('reconcileView: a gone worktree falls back to its own repository main checkout (a promote, 5e)', () => {
  const view = reconcileView({ activeWorktreeId: 'w-x', selected: { worktreeId: 'w-x', path: '/r/two-promoted', repoId: 'r2' }, activeTerminal: {} }, projectV2(fixture()))
  assert.deepEqual(view.selected, { worktreeId: 'w2-main', path: '/r/two', repoId: 'r2' })
  assert.equal(view.activeWorktreeId, '__primary__:r2')
  // A repository that went too: the first one's.
  const gone = reconcileView({ activeWorktreeId: 'w-x', selected: { worktreeId: 'w-x', path: '/r/nine-x', repoId: 'r9' }, activeTerminal: {} }, projectV2(fixture()))
  assert.deepEqual(gone.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
})

test('ordering round-trips: the legacy path order comes back in the id form', () => {
  const p = fixture()
  const { slice, ids } = projectV2(p)
  assert.deepEqual(v2WorktreeOrder(slice.project.worktreeOrder, ids), ['r1 id:w-feat', 'r1 id:w-main', 'r2 id:w2-main'])
})

test('PR notices and review drafts are keyed by worktree id, so two rows at one path keep their own', () => {
  const p = fixture()
  p.repositories[0].worktrees.find((w) => w.id === 'w-feat').prNotice = { title: 'PR #1', text: 'merged', url: 'https://x/1', at: 1 }
  p.repositories[0].worktrees.push({ id: 'k-feat', name: 'feat', path: '/r/one-feat', branch: 'feat-b', isMain: false, loaded: false, server: { id: 'w1', name: 'Server B' }, sessions: [], prNotice: { title: 'PR #2', text: 'checks failed', url: 'https://x/2', at: 2 } })
  const repo = projectV2(p).slice.project.repositories[0]
  assert.deepEqual(repo.worktreePrNotices, { 'w-feat': 'merged', 'k-feat': 'checks failed' })
})

test('every terminal in the slice is a terminal target, and the other way round', () => {
  const p = fixture()
  p.repositories[0].worktrees[1].loaded = true
  for (const project of [fixture(), p]) {
    const { slice } = projectV2(project)
    assert.deepEqual(
      new Set(Object.keys(slice.terminals)),
      new Set(terminalTargets(project).map((t) => t.id))
    )
  }
})

test('the reverse map leads from a v2 worktree id to the legacy instance id', () => {
  const { ids } = projectV2(fixture())
  assert.deepEqual(ids.legacyByWorktree, {
    'w-main': '__primary__:r1',
    'w-feat': 'w-feat',
    'w-gone': 'w-gone',
    'w2-main': '__primary__:r2'
  })
  for (const [worktreeId, legacyId] of Object.entries(ids.legacyByWorktree)) {
    assert.equal(ids.worktrees[legacyId].worktreeId, worktreeId)
  }
})

test('a loaded linked worktree has live terminals under its own id', () => {
  const p = fixture()
  p.repositories[0].worktrees.push({
    id: 'w-x',
    name: 'x',
    path: '/r/one-x',
    branch: 'x',
    isMain: false,
    loaded: true,
    sessions: [session('x1', { ptyId: 'px', status: 'done' }), session('x2', { queue: ['q'] })]
  })
  const { slice, ids } = projectV2(p)
  assert.deepEqual(slice.terminalOrder['w-x'], ['x1', 'x2'])
  assert.equal(slice.loadedWorktrees['w-x'], true)
  assert.equal(slice.terminals.x1.worktreeId, 'w-x')
  assert.equal(slice.terminals.x1.status, 'done')
  assert.deepEqual(slice.terminalQueues.x2, ['q'])
  assert.deepEqual(ids.sessions.x1, { sessionId: 'x1', repoId: 'r1', worktreeId: 'w-x', ptyId: 'px' })
  assert.deepEqual(ids.sessions.x2, { sessionId: 'x2', repoId: 'r1', worktreeId: 'w-x', ptyId: null })
  const instance = slice.project.repositories[0].worktrees.find((w) => w.id === 'w-x')
  assert.deepEqual(instance, { id: 'w-x', name: 'x', path: '/r/one-x', branch: 'x' })
})

test('a loaded worktree with no sessions is loaded with an empty tab order', () => {
  const p = fixture()
  p.repositories[1].worktrees[0].loaded = true
  const projection = projectV2(p)
  assert.equal(projection.slice.loadedWorktrees['__primary__:r2'], true)
  assert.deepEqual(projection.slice.terminalOrder['__primary__:r2'], [])
  assert.equal(projection.slice.project.repositories[1].primaryTerminals, undefined)
  const view = reconcileView({ activeWorktreeId: null, selected: null, activeTerminal: {} }, projection)
  assert.equal('__primary__:r2' in view.activeTerminal, false)
})

test('a main checkout whose path differs from the repository path', () => {
  const p = fixture()
  p.repositories[1].worktrees[0].path = '/srv/two'
  const { slice, ids } = projectV2(p)
  assert.equal(ids.legacyByWorktree['w2-main'], '__primary__:r2')
  assert.deepEqual(slice.hostWorktrees['r2 local'], [{ worktreeId: 'w2-main', path: '/srv/two', repoId: 'r2', isMain: true }])
  assert.equal(slice.project.repositories[1].path, '/r/two')
})

test('an exited session that still lists a pty, and a complete one with none, are both exited', () => {
  const p = fixture()
  p.repositories[0].worktrees[0].sessions = [
    session('e1', { status: 'exited', exitCode: 0, ptyId: 'pe' }),
    session('c1', { status: 'complete' })
  ]
  const { slice, ids } = projectV2(p)
  assert.equal(slice.terminals.e1.status, 'exited')
  assert.equal(slice.terminals.c1.status, 'exited')
  assert.equal(ids.sessions.e1.ptyId, 'pe')
  assert.equal(ids.sessions.c1.ptyId, null)
})

test('reconcileView with no selection picks the first main checkout', () => {
  const view = reconcileView({ activeWorktreeId: null, selected: null, activeTerminal: {} }, projectV2(fixture()))
  assert.deepEqual(view.selected, { worktreeId: 'w-main', path: '/r/one', repoId: 'r1' })
  assert.equal(view.activeWorktreeId, '__primary__:r1')
  const empty = fixture()
  empty.repositories = []
  empty.globalSessions = []
  assert.deepEqual(
    reconcileView({ activeWorktreeId: 'x', selected: null, activeTerminal: {} }, projectV2(empty)),
    { activeWorktreeId: null, selected: null, activeTerminal: {} }
  )
})

test('reconcileView keeps the active-tab map object when nothing in it changed', () => {
  const activeTerminal = { '__primary__:r1': 's2', __global__: 'g1' }
  const first = reconcileView({ activeWorktreeId: null, selected: null, activeTerminal }, projectV2(fixture()))
  assert.equal(first.activeTerminal, activeTerminal)
  const again = reconcileView(first, projectV2(fixture()))
  assert.equal(again.activeTerminal, activeTerminal)
  assert.equal(again.selected, first.selected)
  // A gone tab makes a new map.
  const moved = reconcileView({ ...first, activeTerminal: { ...activeTerminal, __global__: 'closed' } }, projectV2(fixture()))
  assert.notEqual(moved.activeTerminal, activeTerminal)
  assert.deepEqual(moved.activeTerminal, { '__primary__:r1': 's2', __global__: 'g2' })
})

test('shareSlice: an unchanged snapshot keeps every object of the previous slice', () => {
  const prev = projectV2(fixture()).slice
  const next = shareSlice(prev, projectV2(fixture()).slice)
  for (const key of Object.keys(next)) assert.equal(next[key], prev[key], key)
})

test('shareSlice: a status patch replaces only what it changed', () => {
  const prev = projectV2(fixture()).slice
  const snapshot = fixture()
  snapshot.repositories[0].worktrees[0].sessions[0].status = 'attention'
  const next = shareSlice(prev, projectV2(snapshot).slice)
  assert.notEqual(next.terminals, prev.terminals)
  assert.notEqual(next.terminals.s1, prev.terminals.s1)
  assert.equal(next.terminals.s1.status, 'attention')
  // The other sessions, and everything else, keep their objects.
  assert.equal(next.terminals.s2, prev.terminals.s2)
  assert.equal(next.terminals.g1, prev.terminals.g1)
  for (const key of ['project', 'hostWorktrees', 'terminalOrder', 'loadedWorktrees', 'terminalQueues']) assert.equal(next[key], prev[key], key)
})

test('shareSlice: a new worktree keeps the unchanged repositories, rows and branch maps', () => {
  const prev = projectV2(fixture()).slice
  const snapshot = fixture()
  snapshot.repositories[0].worktrees.push({ id: 'w-new', name: 'new', path: '/r/one-new', branch: 'new', isMain: false, loaded: false, sessions: [] })
  const next = shareSlice(prev, projectV2(snapshot).slice)
  assert.notEqual(next.project, prev.project)
  assert.notEqual(next.project.repositories[0], prev.project.repositories[0])
  assert.equal(next.project.repositories[0].worktrees.length, 3)
  assert.equal(next.project.repositories[0].worktrees[0], prev.project.repositories[0].worktrees[0])
  assert.equal(next.project.repositories[0].branchNotes, prev.project.repositories[0].branchNotes)
  assert.equal(next.project.repositories[1], prev.project.repositories[1])
  assert.equal(next.project.worktreeTags, prev.project.worktreeTags)
  assert.equal(next.hostWorktrees['r2 local'], prev.hostWorktrees['r2 local'])
  assert.notEqual(next.hostWorktrees['r1 local'], prev.hostWorktrees['r1 local'])
  assert.equal(next.hostWorktrees['r1 local'][0], prev.hostWorktrees['r1 local'][0])
})

test('shareSlice: a key that went away, or an emptied list, is a new object', () => {
  const prev = projectV2(fixture()).slice
  const snapshot = fixture()
  snapshot.repositories[0].worktrees[0].sessions[0].queue = []
  const next = shareSlice(prev, projectV2(snapshot).slice)
  assert.notEqual(next.terminalQueues, prev.terminalQueues)
  assert.deepEqual(next.terminalQueues, {})
  // Nothing to share with: the new slice as it is.
  const fresh = projectV2(fixture()).slice
  assert.equal(shareSlice({}, fresh).project, fresh.project)
})

test('an open decision becomes the session\'s pending decision, live sessions only', () => {
  const snapshot = fixture()
  const main = snapshot.repositories[0].worktrees[0]
  main.sessions[2].decision = { question: 'Ship it?', at: 1000 }
  snapshot.globalSessions[0].decision = { question: 'Which repo?', at: 2000 }
  // An unloaded worktree's sessions have no tab, so no decision either.
  snapshot.repositories[0].worktrees[1].sessions[0].decision = { question: 'Unseen', at: 3000 }
  const { slice } = projectV2(snapshot)
  assert.deepEqual(slice.decisions, {
    s3: { terminalId: 's3', question: 'Ship it?', requestedAt: 1000 },
    g1: { terminalId: 'g1', question: 'Which repo?', requestedAt: 2000 }
  })
  assert.deepEqual(projectV2(fixture()).slice.decisions, {})
})

test('shareSlice: only plain objects are compared by keys; a changed Date is the new one', () => {
  const prev = { project: { at: new Date(1), plain: { a: 1 } } }
  const next = { project: { at: new Date(2), plain: { a: 1 } } }
  const out = shareSlice(prev, next)
  assert.equal(out.project.at, next.project.at)
  assert.equal(out.project.plain, prev.project.plain)
  // A null-prototype object is plain too.
  const bare = Object.assign(Object.create(null), { a: 1 })
  assert.equal(shareSlice({ project: bare }, { project: Object.assign(Object.create(null), { a: 1 }) }).project, bare)
})

test('automations are carried into the project file as they are; none, no key', () => {
  const automations = [{ id: 'a', name: 'N', prompt: 'p', schedule: { cron: '0 9 * * *', tz: 'UTC' }, enabled: true, createdAt: 1, lastSlot: 1, history: [] }]
  assert.deepEqual(projectV2({ ...fixture(), automations }).slice.project.automations, automations)
  assert.equal('automations' in projectV2(fixture()).slice.project, false)
})

test('tasks are carried into the project file as they are; none, no key; tasksEnabled comes with the settings', () => {
  const tasks = [{ id: 't', title: 'Fix it', createdAt: 1, updatedAt: 2 }]
  assert.deepEqual(projectV2({ ...fixture(), tasks }).slice.project.tasks, tasks)
  assert.equal('tasks' in projectV2(fixture()).slice.project, false)
  const p = fixture()
  p.settings = { ...p.settings, tasksEnabled: true }
  assert.equal(projectV2(p).slice.project.tasksEnabled, true)
})

test('workflows and their active runs are carried into the project file as they are; none, no key', () => {
  const workflows = [{ id: 'wf1', name: 'Ship', enabled: true, version: 2, inputs: [], nodes: [], edges: [], settings: { concurrency: 'skip' }, createdAt: 1, updatedAt: 2 }]
  const workflowRuns = [{ id: 'run1', workflowId: 'wf1', status: 'running', subject: null, by: 'user', startedAt: 3, updatedAt: 4 }]
  const { slice } = projectV2({ ...fixture(), workflows, workflowRuns })
  assert.deepEqual(slice.project.workflows, workflows)
  assert.deepEqual(slice.project.workflowRuns, workflowRuns)
  const none = projectV2({ ...fixture(), workflows: [], workflowRuns: [] }).slice.project
  assert.equal('workflows' in none, false)
  assert.equal('workflowRuns' in none, false)
  assert.equal('workflows' in projectV2(fixture()).slice.project, false)
})

test('waiting workflow decisions are carried into the project file as they are; none, no key', () => {
  const pendingDecisions = [{ runId: 'run1', workflowId: 'wf1', workflowName: 'Ship', nodeId: 'ask', step: 0, question: 'Ship x?', options: [{ key: 'ship', label: 'Ship it' }, { key: 'hold', label: 'Hold' }], worktreeId: null, since: 5 }]
  assert.deepEqual(projectV2({ ...fixture(), pendingDecisions }).slice.project.pendingDecisions, pendingDecisions)
  assert.equal('pendingDecisions' in projectV2({ ...fixture(), pendingDecisions: [] }).slice.project, false)
  assert.equal('pendingDecisions' in projectV2(fixture()).slice.project, false)
})

test("an automation's run tab carries its context; a normal tab has none", () => {
  const p = fixture()
  p.globalSessions.push(session('g3', { context: { kind: 'automation', automationId: 'a1' } }))
  const { slice } = projectV2(p)
  assert.deepEqual(slice.terminals.g3.context, { kind: 'automation', automationId: 'a1' })
  assert.equal('context' in slice.terminals.g1, false)
  assert.deepEqual(slice.terminalOrder.__global__, ['g1', 'g2', 'g3'])
})

// Worker servers (1b): the fields home's topic carries for the project's workers and the rows on them.
function workerFixture(serverOffline) {
  const p = fixture()
  p.workers = [{ id: 'w1', url: 'ws://b/', name: 'Server B', accepting: true }]
  p.workerStatus = { w1: serverOffline ? { state: 'offline' } : { state: 'connected', load: { runningAgents: 1, loadavg1: 0.5, cpus: 8 } } }
  p.homeLoad = { runningAgents: 2, loadavg1: 1.5, cpus: 10 }
  p.homeLabels = { detected: ['macos'], custom: ['gpu'] }
  p.repositories[0].worktrees.push({
    id: 'w-remote',
    name: 'remote',
    path: '/b/one-remote',
    branch: 'remote',
    isMain: false,
    loaded: true,
    server: { id: 'w1', name: 'Server B' },
    ...(serverOffline ? { serverOffline: true } : {}),
    sessions: [session('s9', { status: 'working' })]
  })
  return p
}

test('worker servers: the project carries workers, workerStatus, homeLoad and homeLabels as they are; none, no keys', () => {
  const p = workerFixture(false)
  const { slice } = projectV2(p)
  assert.deepEqual(slice.project.workers, p.workers)
  assert.deepEqual(slice.project.workerStatus, p.workerStatus)
  assert.deepEqual(slice.project.homeLoad, p.homeLoad)
  assert.deepEqual(slice.project.homeLabels, p.homeLabels)
  const bare = projectV2(fixture()).slice.project
  for (const key of ['workers', 'workerStatus', 'homeLoad', 'homeLabels']) assert.equal(Object.hasOwn(bare, key), false, key)
  const next = shareSlice(slice, projectV2(workerFixture(false)).slice)
  assert.equal(next.project.workers, slice.project.workers)
})

test('worker servers: a worker row has worker (and workerOffline while offline); a home row has neither', () => {
  const rows = (p) => projectV2(p).slice.hostWorktrees['r1 local']
  const online = rows(workerFixture(false))
  assert.deepEqual(online.find((r) => r.path === '/b/one-remote'), {
    worktreeId: 'w-remote', path: '/b/one-remote', repoId: 'r1', isMain: false, branch: 'remote', worker: { id: 'w1', name: 'Server B' }
  })
  const home = online.find((r) => r.path === '/r/one-feat')
  assert.equal(Object.hasOwn(home, 'worker'), false)
  assert.equal(Object.hasOwn(home, 'workerOffline'), false)
  const offline = rows(workerFixture(true)).find((r) => r.path === '/b/one-remote')
  assert.equal(offline.workerOffline, true)
  assert.deepEqual(offline.worker, { id: 'w1', name: 'Server B' })
})

test("worker servers: an offline worker's session keeps its status with no pty and names the worker; a connected one's is exited", () => {
  const off = projectV2(workerFixture(true))
  assert.equal(off.slice.terminals.s9.status, 'working')
  assert.equal(off.slice.terminals.s9.workerOffline, 'Server B')
  assert.equal(off.ids.sessions.s9.ptyId, null)
  const on = projectV2(workerFixture(false))
  assert.equal(on.slice.terminals.s9.status, 'exited')
  assert.equal(Object.hasOwn(on.slice.terminals.s9, 'workerOffline'), false)
  // Home's own sessions are untouched.
  assert.equal(Object.hasOwn(off.slice.terminals.s1, 'workerOffline'), false)
})

test("worker servers: the id map marks a worker row's worktree (worker: true); home's rows have no worker key", () => {
  const { ids } = projectV2(workerFixture(false))
  assert.deepEqual(ids.worktrees['w-remote'], { repoId: 'r1', worktreeId: 'w-remote', worker: true })
  for (const [id, ref] of Object.entries(ids.worktrees)) if (id !== 'w-remote') assert.equal(Object.hasOwn(ref, 'worker'), false, id)
})

// 2c-2b: a worker's main checkout row is the worker's, not the repository's primary tab
function workerMainFixture() {
  const p = workerFixture(false)
  p.repositories[0].worktrees.push({
    id: 'w-bmain', name: 'one', path: '/b/one', branch: 'main', isMain: true, loaded: false,
    server: { id: 'w1', name: 'Server B' }, sessions: [session('s8', { status: 'idle' })]
  })
  return p
}

test("2c-2b: a worker's main row keeps its own id, is an instance, and leaves home's primary tab alone", () => {
  const { slice, ids } = projectV2(workerMainFixture())
  const primary = primaryWorktreeId('r1')
  assert.equal(ids.worktrees[primary].worktreeId, 'w-main', "home's main is still the primary tab")
  assert.equal(ids.legacyByWorktree['w-main'], primary)
  assert.deepEqual(ids.worktrees['w-bmain'], { repoId: 'r1', worktreeId: 'w-bmain', worker: true })
  assert.equal(ids.legacyByWorktree['w-bmain'], 'w-bmain')
  const repo = slice.project.repositories.find((r) => r.id === 'r1')
  assert.equal(repo.worktrees.some((w) => w.id === 'w-bmain' && w.path === '/b/one'), true, 'an instance of its own')
  assert.equal((repo.primaryTerminals ?? []).some((t) => t.sessionId === 's8'), false, "its saved sessions are not the primary tab's")
  const row = slice.hostWorktrees['r1 local'].find((r) => r.path === '/b/one')
  assert.deepEqual(row, { worktreeId: 'w-bmain', path: '/b/one', repoId: 'r1', isMain: true, branch: 'main', worker: { id: 'w1', name: 'Server B' } })
})
