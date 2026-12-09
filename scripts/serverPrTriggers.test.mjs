// scripts/serverPrTriggers.test.mjs — the PR watch's quiet polls for PR-triggered workflows (W3a): while the
// project has one, every linked PR is polled; an unwatched one only reports to onPrEvent (no prompt, no notice,
// no push), and merged or closed ends its polling until the link changes. Watched PRs keep their behaviour and
// report to onPrEvent too, except on their first poll since the server started: for the triggers, a PR's first
// poll is a baseline, watched or not. A made-up provider; nothing reaches a real PR host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { FAILS_BEFORE_NOTICE, PrWatcher, quietPrTargets } from '../server/src/prWatch/watcher.ts'
import { prTriggerEventOf } from '../server/src/workflows/triggers.ts'
import { PR_OPENED_WINDOW_MS, opensNow } from '../src/shared/prWatch.ts'

const EX = 'https://code.example/app/pr/5'
const open = (over = {}) => ({ number: 5, state: 'OPEN', mergeable: 'MERGEABLE', headSha: 'h1', checks: 'pending', failed: [], commentTimes: [], ...over })

/** A provider owning code.example links, answering `views` in turn (an Error is thrown) */
function example(views, reads) {
  return {
    id: 'example', hint: 'an Example link', signInName: 'example-cli',
    parse: (i) => (i.startsWith('https://code.example/') ? { url: i, number: Number(i.split('/').pop()), label: `!${i.split('/').pop()}` } : null),
    owns: (u) => u.startsWith('https://code.example/'),
    available: async () => true,
    read: async (pr) => {
      reads.push(pr.url)
      const next = views.shift()
      if (next instanceof Error) throw next
      if (typeof next === 'function') return next()
      if (!next) throw new Error('the test gave no more views')
      return next
    },
    headBranch: async () => null,
    fetchRef: (n) => `refs/example/${n}`,
    promptHint: { checks: 'c {url}', comments: 'm {url}' }
  }
}

function project({ pr = EX, prWatch } = {}) {
  return {
    id: 'p1', name: 'Demo', settings: {}, globalSessions: [],
    repositories: [{
      id: 'r1', name: 'app', path: '/repo', branchData: { feature: { ...(pr ? { pr } : {}), ...(prWatch ? { prWatch } : {}) } },
      worktrees: [
        { id: 'w0', name: 'app', path: '/repo', isMain: true, loaded: false, sessions: [] },
        { id: 'w1', name: 'feature', path: '/repo-feature', branch: 'feature', isMain: false, loaded: true, sessions: [{ id: 's1', title: 'Claude', llm: { provider: 'claude' }, queue: [], status: 'idle' }] }
      ]
    }]
  }
}

function setup({ initial = project(), views = [], listening = true, view, workerState } = {}) {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [initial])
  const queued = []
  const reports = []
  const events = []
  const reads = []
  const state = { listening, now: 1000 }
  const provider = example(views, reads)
  const watcher = new PrWatcher({
    projects,
    sessions: { enqueue: (p) => queued.push(p), refreshAttention() {} },
    providers: { forProject: () => [provider], all: () => [provider] },
    onReport: (p) => reports.push(p),
    quietTargets: () => {
      if (state.listening === 'throw') throw new Error('boom')
      return state.listening
    },
    onPrEvent: (e) => events.push(e),
    now: () => state.now,
    schedule: () => ({ cancel() {} }),
    ...(view ? { view: view(projects) } : {}),
    ...(workerState ? { workerState } : {})
  })
  const round = async () => {
    await watcher.checkSignIn()
    await watcher.round()
  }
  return {
    watcher, projects, queued, reports, events, reads, views, state, round,
    data: () => projects.require('p1').repositories[0].branchData.feature,
    worktree: () => projects.require('p1').repositories[0].worktrees[1]
  }
}
const fact = (event) => ({ projectId: 'p1', repoId: 'r1', branch: 'feature', url: EX, event })

test('no PR workflow listening: an unwatched PR is not polled', async () => {
  const s = setup({ listening: false })
  await s.round()
  assert.deepEqual(s.reads, [])
})

test('listening: the first poll is a baseline; later changes reach onPrEvent and nothing else', async () => {
  const s = setup({ views: [open(), open({ checks: 'failing', failed: ['build'] }), open({ checks: 'failing', failed: ['build'], commentTimes: ['2026-01-01T00:00:00Z'] })] })
  await s.round()
  assert.deepEqual([s.reads.length, s.events], [1, []])
  await s.round()
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'checksFailed', names: ['build'] }), fact({ kind: 'comments', count: 1 })])
  assert.deepEqual([s.queued, s.reports, s.worktree().prNotice], [[], [], undefined])
  assert.deepEqual(s.data(), { pr: EX }, 'no watch is made')
})

test('merged ends quiet polling until the link changes; a first poll that finds it closed reports nothing', async () => {
  const s = setup({ views: [open(), open({ state: 'MERGED' })] })
  await s.round()
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'merged' })])
  await s.round()
  assert.equal(s.reads.length, 2, 'not polled after merged')
  const OTHER = 'https://code.example/app/pr/6'
  s.projects.apply('p1', (d) => { d.repositories[0].branchData.feature.pr = OTHER })
  s.views.push(open({ number: 6, state: 'CLOSED' }))
  await s.round()
  await s.round()
  assert.deepEqual([s.reads, s.events.length], [[EX, EX, OTHER], 1])
})

test('a watched PR keeps its prompt, notice and report, and its events reach onPrEvent too', async () => {
  const s = setup({ initial: project({ prWatch: {} }), views: [open(), open({ checks: 'failing', failed: ['build'] })] })
  await s.round()
  await s.round()
  assert.equal(s.reads.length, 2, 'polled once a round, by its watch')
  assert.equal(s.queued.length, 1)
  assert.equal(s.worktree().prNotice.title, 'PR !5')
  assert.equal(s.reports.length, 1)
  assert.deepEqual(s.events, [fact({ kind: 'checksFailed', names: ['build'] })])
})

test("a watched PR's first poll since the server started is the triggers' baseline: merged is reported to the user, not to onPrEvent", async () => {
  const s = setup({ initial: project({ prWatch: {} }), views: [open({ state: 'MERGED' })] })
  await s.round()
  assert.deepEqual(s.events, [])
  assert.equal(s.reports.length, 1, 'the user still hears of it, as today')
  assert.deepEqual(s.data(), { pr: EX }, 'the watch ended')
})

test('a PR that merged while quiet and is then watched again fires merged once', async () => {
  const s = setup({ initial: project({ prWatch: {} }), views: [open(), open(), open({ state: 'MERGED' }), open({ state: 'MERGED' })] })
  await s.round() // watched: the baseline
  s.projects.apply('p1', (d) => { delete d.repositories[0].branchData.feature.prWatch })
  await s.round() // quiet: the baseline
  await s.round() // quiet: merged
  s.projects.apply('p1', (d) => { d.repositories[0].branchData.feature.prWatch = {} })
  await s.round() // watched again: a baseline for the triggers
  assert.equal(s.reads.length, 4)
  assert.deepEqual(s.events, [fact({ kind: 'merged' })])
})

test('a watched PR that merged, watched again, fires merged once', async () => {
  const s = setup({ initial: project({ prWatch: {} }), views: [open(), open({ state: 'MERGED' }), open({ state: 'MERGED' }), open({ state: 'MERGED' })] })
  await s.round() // watched: the baseline
  await s.round() // watched: merged, the watch ends
  await s.round() // quiet: the baseline finds it merged
  s.projects.apply('p1', (d) => { d.repositories[0].branchData.feature.prWatch = {} })
  await s.round() // watched again: reported to the user, a baseline for the triggers
  assert.equal(s.reads.length, 4)
  assert.deepEqual(s.events, [fact({ kind: 'merged' })])
})

test('listening: checks passed, a conflict and closed each reach onPrEvent', async () => {
  const s = setup({
    views: [open({ checks: 'failing', failed: ['build'] }), open({ checks: 'passing' }), open({ checks: 'passing', mergeable: 'CONFLICTING' }), open({ checks: 'passing', mergeable: 'CONFLICTING', state: 'CLOSED' })]
  })
  for (let i = 0; i < 4; i++) await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'checksPassed' }), fact({ kind: 'conflict' }), fact({ kind: 'closed' })])
  assert.deepEqual([s.queued, s.reports], [[], []])
})

test("a quiet PR that can't be read raises no notice, however often it fails", async () => {
  const s = setup({ views: Array.from({ length: FAILS_BEFORE_NOTICE + 1 }, () => new Error('offline')) })
  for (let i = 0; i <= FAILS_BEFORE_NOTICE; i++) await s.round()
  assert.deepEqual([s.reads.length, s.worktree().prNotice, s.events], [FAILS_BEFORE_NOTICE + 1, undefined, []])
})

test('quietTargets that throws counts as not listening', async () => {
  const s = setup({ listening: 'throw' })
  await s.round()
  assert.deepEqual(s.reads, [])
})

test('quietPrTargets: linked, unwatched, checked out, owned, in a listening project', () => {
  const p = project()
  const repo = p.repositories[0]
  repo.branchData.watched = { pr: 'https://code.example/app/pr/7', prWatch: {} }
  repo.branchData.away = { pr: 'https://code.example/app/pr/8' }
  repo.branchData.foreign = { pr: 'https://elsewhere.example/pr/9' }
  repo.worktrees.push({ id: 'w2', name: 'watched', path: '/w', branch: 'watched', isMain: false, loaded: true, sessions: [] })
  repo.worktrees.push({ id: 'w3', name: 'foreign', path: '/f', branch: 'foreign', isMain: false, loaded: true, sessions: [] })
  const provider = example([], [])
  const targets = quietPrTargets([p], () => [provider], () => true)
  assert.deepEqual(targets, [{ projectId: 'p1', repoId: 'r1', branch: 'feature', url: EX, number: 5, label: '!5', providerId: 'example' }])
  assert.deepEqual(quietPrTargets([p], () => [provider], () => false), [])
})

test('prTriggerEventOf: a failed check names its checks, comments their count', () => {
  const base = { projectId: 'p1', repoId: 'r1', branch: 'b', url: EX }
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'checksFailed', names: ['build'] } }), { kind: 'pr', ...base, event: 'checksFailed', checks: ['build'], comments: 0 })
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'comments', count: 3 } }), { kind: 'pr', ...base, event: 'comments', checks: [], comments: 3 })
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'merged' } }), { kind: 'pr', ...base, event: 'merged', checks: [], comments: 0 })
})

// ---- Workflows W3b: approved and changes requested ---------------------------------------------

test('W3b: a quiet PR\'s review decision changing reaches onPrEvent, after the baseline, once per change', async () => {
  const s = setup({ views: [open({ review: 'approved' }), open({ review: 'none' }), open({ review: 'approved' }), open({ review: 'approved' }), open({ review: 'changesRequested' })] })
  for (let i = 0; i < 5; i++) await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'approved' }), fact({ kind: 'changesRequested' })], 'the first poll (already approved) is the baseline')
  assert.deepEqual([s.queued, s.reports, s.worktree().prNotice], [[], [], undefined])
})

test('W3b: a watched PR\'s review events reach onPrEvent only: no prompt, notice or report for them; its other events as before', async () => {
  const failing = { checks: 'failing', failed: ['build'] }
  const s = setup({ initial: project({ prWatch: {} }), views: [open({ review: 'none' }), open({ review: 'approved', ...failing }), open({ review: 'changesRequested', ...failing })] })
  await s.round() // the baseline
  await s.round() // checks failed and approved
  assert.deepEqual(s.events, [fact({ kind: 'checksFailed', names: ['build'] }), fact({ kind: 'approved' })])
  assert.deepEqual(s.reports.map((r) => r.events), [[{ kind: 'checksFailed', names: ['build'] }]], 'the report has the checks only')
  assert.equal(s.queued.length, 1)
  assert.doesNotMatch(s.queued[0].text, /approv/i)
  assert.equal(s.worktree().prNotice.text, 'Checks failed — prompt queued for Claude')
  await s.round() // changes requested only
  assert.deepEqual(s.events.at(-1), fact({ kind: 'changesRequested' }))
  assert.deepEqual([s.queued.length, s.reports.length], [1, 1], 'nothing new for the user')
  assert.equal(s.data().prWatch.seen.review, 'changesRequested', 'remembered with the watch')
})

test('prTriggerEventOf (W3b): approved and changes requested carry no checks and no comments', () => {
  const base = { projectId: 'p1', repoId: 'r1', branch: 'b', url: EX }
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'approved' } }), { kind: 'pr', ...base, event: 'approved', checks: [], comments: 0 })
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'changesRequested' } }), { kind: 'pr', ...base, event: 'changesRequested', checks: [], comments: 0 })
})

// ---- Workflows W5: opened, once per link branch.setPr set -----------------------------------------

/** A project as branch.setPr leaves it: the link, and its opened event still to fire */
const linked = (over = {}) => {
  const p = project(over)
  p.repositories[0].branchData.feature.prOpenPending = EX
  p.repositories[0].branchData.feature.prOpenPendingAt = 1000
  return p
}

test('W5: opened fires once, for a PR linked by branch.setPr, on its first open read; saved, so a restart does not repeat it', async () => {
  const saved = []
  const s = setup({ initial: linked(), views: [open(), open()] })
  const realApply = s.projects.apply.bind(s.projects)
  s.projects.apply = (id, fn, o) => {
    const before = s.projects.require(id)
    const out = realApply(id, fn, o)
    if (s.projects.require(id) !== before && o?.persist !== false) saved.push(structuredClone(s.projects.require(id)))
    return out
  }
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'opened' })], 'not held back by the baseline')
  assert.equal(s.data().prOpenPending, undefined)
  assert.equal(saved.length, 1, 'cleared in one save')
  assert.equal(saved[0].repositories[0].branchData.feature.prOpenPending, undefined)
  assert.deepEqual([s.queued, s.reports, s.worktree().prNotice], [[], [], undefined], 'never prompted, reported or noticed')
  await s.round()
  assert.deepEqual(s.events.length, 1, 'not again on the next poll')
  assert.equal(saved.length, 1, 'a poll with nothing pending saves nothing')
  const restarted = setup({ initial: saved[0], views: [open()] })
  await restarted.round()
  assert.deepEqual([restarted.reads.length, restarted.events], [1, []], 'a new watcher over the saved project does not repeat it')
})

test('W5: a merged or closed read clears prOpenPending without opened; a pre-W5 link (no prOpenPending) never fires', async () => {
  for (const state of ['MERGED', 'CLOSED']) {
    const s = setup({ initial: linked(), views: [open({ state })] })
    await s.round()
    assert.deepEqual(s.events, [], state)
    assert.equal(s.data().prOpenPending, undefined, state)
  }
  const watched = setup({ initial: linked({ prWatch: {} }), views: [open({ state: 'MERGED' })] })
  await watched.round()
  assert.deepEqual(watched.events, [])
  assert.deepEqual(watched.data(), { pr: EX }, 'the watch ended and the mark went with it')
  const old = setup({ views: [open(), open()] })
  await old.round()
  await old.round()
  assert.deepEqual(old.events, [])
  const oldWatched = setup({ initial: project({ prWatch: {} }), views: [open(), open()] })
  await oldWatched.round()
  await oldWatched.round()
  assert.deepEqual(oldWatched.events, [])
})

test('W5: a stale prOpenPending (for another link) is dropped without opened', async () => {
  const p = project()
  p.repositories[0].branchData.feature.prOpenPending = 'https://code.example/app/pr/4'
  const s = setup({ initial: p, views: [open()] })
  await s.round()
  assert.deepEqual(s.events, [])
  assert.equal(s.data().prOpenPending, undefined)
})

test('W5: a watched PR fires opened too, on its first poll since start (the W3a baseline does not hold it back), never prompted or noticed', async () => {
  const s = setup({ initial: linked({ prWatch: {} }), views: [open({ checks: 'failing', failed: ['build'] }), open({ checks: 'failing', failed: ['build'] }), open({ checks: 'passing' })] })
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'opened' })], 'the baseline holds back nothing but the other events')
  assert.equal(s.data().prOpenPending, undefined)
  assert.equal(s.data().prOpenPendingAt, undefined)
  assert.ok(s.data().prWatch.seen, 'the watch saved what it saw, in the same save')
  assert.deepEqual([s.queued, s.reports, s.worktree().prNotice], [[], [], undefined], 'opened is never prompted, reported or noticed')
  await s.round()
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'opened' }), fact({ kind: 'checksPassed' })], 'opened once; later events as before')
  assert.equal(s.reports.length, 1)
  assert.doesNotMatch(s.queued[0].text, /opened/i)
})

const HOUR = 60 * 60 * 1000

test('W5: linked while no workflow listened, then one is enabled within PR_OPENED_WINDOW_MS: opened fires on the first read', async () => {
  const s = setup({ initial: linked(), views: [open()], listening: false })
  await s.round()
  await s.round()
  assert.deepEqual(s.reads, [], 'not polled while nothing listens')
  s.state.now += 23 * HOUR
  s.state.listening = true
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'opened' })])
  assert.deepEqual([s.data().prOpenPending, s.data().prOpenPendingAt], [undefined, undefined])
})

test('W5: past PR_OPENED_WINDOW_MS the mark is cleared without opened, quiet or watched', async () => {
  assert.equal(PR_OPENED_WINDOW_MS, 24 * HOUR)
  for (const prWatch of [undefined, {}]) {
    const s = setup({ initial: linked({ prWatch }), views: [open()] })
    s.state.now = 1000 + PR_OPENED_WINDOW_MS + 1
    await s.round()
    assert.deepEqual(s.events, [], prWatch ? 'watched' : 'quiet')
    assert.deepEqual([s.data().prOpenPending, s.data().prOpenPendingAt], [undefined, undefined])
  }
  const edge = setup({ initial: linked(), views: [open()] })
  edge.state.now = 1000 + PR_OPENED_WINDOW_MS
  await edge.round()
  assert.deepEqual(edge.events, [fact({ kind: 'opened' })], 'exactly at the window still fires')
})

test('W5: a mark stamped more than PR_OPENED_WINDOW_MS in the future (a clock that jumped back) is stale too', async () => {
  const mark = (at) => ({ prOpenPending: EX, prOpenPendingAt: at })
  assert.equal(opensNow(mark(1000), EX, 'OPEN', 1000), true)
  assert.equal(opensNow(mark(1000 + PR_OPENED_WINDOW_MS), EX, 'OPEN', 1000), true, 'exactly at the window, ahead')
  assert.equal(opensNow(mark(1000 + PR_OPENED_WINDOW_MS + 1), EX, 'OPEN', 1000), false)
  assert.equal(opensNow(mark(1000 - PR_OPENED_WINDOW_MS - 1), EX, 'OPEN', 1000), false)
  const p = linked()
  p.repositories[0].branchData.feature.prOpenPendingAt = 1000 + PR_OPENED_WINDOW_MS + 1
  const s = setup({ initial: p, views: [open()] })
  await s.round()
  assert.deepEqual(s.events, [])
  assert.deepEqual([s.data().prOpenPending, s.data().prOpenPendingAt], [undefined, undefined])
})

test('W5: a mark without its time never fires; the read just clears it', async () => {
  const p = linked()
  delete p.repositories[0].branchData.feature.prOpenPendingAt
  const s = setup({ initial: p, views: [open()] })
  await s.round()
  assert.deepEqual(s.events, [])
  assert.equal(s.data().prOpenPending, undefined)
})

test('W5: a failed read keeps the mark; the next good read fires it', async () => {
  const s = setup({ initial: linked(), views: [new Error('offline'), open()] })
  await s.round()
  assert.deepEqual(s.events, [])
  assert.equal(s.data().prOpenPending, EX)
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'opened' })])
  assert.equal(s.data().prOpenPending, undefined)
})

test('W5: the link changed while it was read (branch.setPr meanwhile): the old read neither fires nor clears the new mark', async () => {
  const OTHER = 'https://code.example/app/pr/6'
  let s
  const relink = () => {
    s.projects.apply('p1', (d) => Object.assign(d.repositories[0].branchData.feature, { pr: OTHER, prOpenPending: OTHER, prOpenPendingAt: 1000 }))
    return open()
  }
  for (const prWatch of [undefined, {}]) {
    s = setup({ initial: linked({ prWatch }), views: [relink] })
    await s.round()
    assert.deepEqual(s.events, [], prWatch ? 'watched' : 'quiet')
    assert.deepEqual([s.data().pr, s.data().prOpenPending, s.data().prOpenPendingAt], [OTHER, OTHER, 1000])
  }
})

test('prTriggerEventOf (W5): opened carries no checks and no comments', () => {
  const base = { projectId: 'p1', repoId: 'r1', branch: 'b', url: EX }
  assert.deepEqual(prTriggerEventOf({ ...base, event: { kind: 'opened' } }), { kind: 'pr', ...base, event: 'opened', checks: [], comments: 0 })
})

/** 2c-2a: the PR's branch checked out on a worker only: home's saved project has no worktree on it */
const workerOnly = (over) => {
  const p = project(over)
  p.repositories[0].worktrees = p.repositories[0].worktrees.slice(0, 1)
  return p
}
const KW = { id: 'kw', name: 'feature', path: '/mac/feature', branch: 'feature', isMain: false, loaded: true, sessions: [], server: { id: 'wk1', name: 'mac-mini' } }
const combinedOf = (projects) => (id) => {
  const p = projects.require(id)
  return { ...p, repositories: p.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, KW] })) }
}

test("2c-2a: a branch checked out only on a worker is polled for the triggers (the view); its events reach onPrEvent, never a prompt or notice", async () => {
  const s = setup({ initial: workerOnly(), views: [open(), open({ checks: 'failing', failed: ['build'] })], view: combinedOf })
  await s.round()
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'checksFailed', names: ['build'] })])
  assert.deepEqual([s.queued, s.reports], [[], []])
  const plain = setup({ initial: workerOnly(), views: [open()] })
  await plain.round()
  assert.deepEqual(plain.reads, [], 'without the view: no worktree has the branch, nothing is polled')
})

test("2c-2a: a watched PR on a worker's branch keeps its seen (not forgotten as unpolled) and fires its events to the triggers only", async () => {
  const s = setup({ initial: workerOnly({ prWatch: {} }), views: [open(), open({ checks: 'failing', failed: ['build'] }), open({ checks: 'failing', failed: ['build'] })], view: combinedOf })
  await s.round()
  assert.ok(s.data().prWatch.seen, 'the baseline is kept')
  await s.round()
  await s.round()
  assert.deepEqual(s.events, [fact({ kind: 'checksFailed', names: ['build'] })], 'once: seen moved')
  assert.deepEqual([s.queued, s.reports, s.projects.require('p1').repositories[0].worktrees.length], [[], [], 1], 'no prompt, no report, no row added to the saved project')
})

/** 2c-2a: home's saved project with a worker wk1; the view as the hub publishes it (workerStatus set) */
const withWorker = (p) => ({ ...p, workers: [{ id: 'wk1', url: 'ws://mac', name: 'mac-mini', accepting: true }] })
const SEEN = { checks: 'aaa none', conflict: false, review: 'none' }
const published = (rows) => (projects) => (id) => {
  const p = projects.require(id)
  return { ...p, workerStatus: { wk1: { state: 'connected' } }, repositories: p.repositories.map((r) => ({ ...r, worktrees: [...r.worktrees, ...rows] })) }
}

test("2c-2a: a worker not online yet (no rows before its first snapshot) or a view without its rows (decorate's fallback): the worker branch's seen is kept", async () => {
  const offline = setup({ initial: withWorker(workerOnly({ prWatch: { seen: SEEN } })), view: published([]), workerState: () => 'offline' })
  await offline.round()
  assert.deepEqual([offline.data().prWatch, offline.reads], [{ seen: SEEN }, []], 'kept, not polled (no row to poll)')
  const fallback = setup({ initial: withWorker(workerOnly({ prWatch: { seen: SEEN } })), view: (projects) => (id) => projects.require(id), workerState: () => 'online' })
  await fallback.round()
  assert.deepEqual(fallback.data().prWatch, { seen: SEEN }, "the view is home's saved project: the worker's rows are left out, not gone")
  const online = setup({ initial: withWorker(workerOnly({ prWatch: { seen: SEEN } })), view: published([]), workerState: () => 'online' })
  await online.round()
  assert.deepEqual(online.data().prWatch, {}, 'every worker up and no row has the branch: forgotten')
})

test("2c-2a: an offline worker's last known row keeps its PR's seen and is still polled", async () => {
  const row = { ...KW, serverOffline: true }
  const s = setup({ initial: withWorker(workerOnly({ prWatch: { seen: SEEN } })), views: [open()], view: published([row]), workerState: () => 'offline' })
  await s.round()
  assert.deepEqual(s.reads, [EX], 'polled')
  assert.ok(s.data().prWatch.seen, 'seen kept')
})

test('2c-2a: a branch checked out on home and on a worker is one PR target: one read a round, one event', async () => {
  const s = setup({ initial: withWorker(project()), views: [open(), open({ checks: 'failing', failed: ['build'] })], view: published([KW]), workerState: () => 'online' })
  await s.round()
  await s.round()
  assert.deepEqual([s.reads.length, s.events], [2, [fact({ kind: 'checksFailed', names: ['build'] })]])
})
