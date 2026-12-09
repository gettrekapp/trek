// scripts/serverTicketWatch.test.mjs — Workflows W3c: the ticket watch (server/src/workflows/ticketWatch.ts):
// which tickets a project links, how a provider's answer compares with what was seen (Task 4), and the
// watch itself over fake providers and a fake clock (Task 5).
import test from 'node:test'
import assert from 'node:assert/strict'
import { FAILS_BEFORE_PROBLEM, NOTE_WRITE_MS, TICKET_WATCH_MS, branchTicket, createTicketWatch, diffStatuses, linkedTickets, readTimeoutMsFor } from '../server/src/workflows/ticketWatch.ts'

const wt = (id, branch, more = {}) => ({ id, name: id, path: `/${id}`, branch, isMain: false, loaded: true, sessions: [], ...more })

test('linkedTickets: each ticket linked on a branch a worktree on disk has checked out, with every worktree that links it', () => {
  const project = {
    repositories: [
      {
        id: 'r1',
        branchData: { a: { ticket: 'ENG-7' }, gone: { ticket: 'ENG-9' }, d: { note: 'no ticket' }, e: { ticket: '' }, unused: { ticket: 'ENG-5' }, c: { ticket: 'ENG-8' } },
        worktrees: [wt('wa', 'a'), wt('wg', 'gone', { missing: true }), wt('wd', 'd'), wt('we', 'e'), wt('wh', undefined), wt('wk', 'constructor'), wt('wc', 'c')]
      },
      { id: 'r2', branchData: { a: { ticket: 'ENG-7' } }, worktrees: [wt('x', 'a')] }
    ]
  }
  assert.deepEqual([...linkedTickets(project)], [
    ['ENG-7', [{ repoId: 'r1', worktreeId: 'wa', branch: 'a' }, { repoId: 'r2', worktreeId: 'x', branch: 'a' }]],
    ['ENG-8', [{ repoId: 'r1', worktreeId: 'wc', branch: 'c' }]]
  ])
  assert.deepEqual([...linkedTickets({ repositories: [] })], [])
})

test("2c-2a: linkedTickets on the combined view: a branch checked out on home and a worker links once, home's row first", () => {
  const onMac = { server: { id: 'wk1', name: 'mac-mini' } }
  const project = {
    repositories: [
      { id: 'r1', branchData: { a: { ticket: 'ENG-7' }, b: { ticket: 'ENG-8' } }, worktrees: [wt('ka', 'a', onMac), wt('wa', 'a'), wt('kb', 'b', onMac), wt('kb2', 'b', { server: { id: 'wk2', name: 'pc' } })] },
      { id: 'r2', branchData: { a: { ticket: 'ENG-7' } }, worktrees: [wt('x', 'a'), wt('kx', 'a', onMac)] }
    ]
  }
  assert.deepEqual([...linkedTickets(project)], [
    ['ENG-7', [{ repoId: 'r1', worktreeId: 'wa', branch: 'a' }, { repoId: 'r2', worktreeId: 'x', branch: 'a' }]],
    ['ENG-8', [{ repoId: 'r1', worktreeId: 'kb', branch: 'b' }]]
  ], "home's row over a worker's, wherever it is listed; with no home row, the first worker's")
})

test("branchTicket: the branch's ticket; none for no entry, no ticket, an empty one, or a name an object inherits", () => {
  const repo = { branchData: { a: { ticket: 'ENG-7' }, d: { note: 'x' }, e: { ticket: '' } } }
  assert.equal(branchTicket(repo, 'a'), 'ENG-7')
  assert.equal(branchTicket(repo, 'd'), undefined)
  assert.equal(branchTicket(repo, 'e'), undefined)
  assert.equal(branchTicket(repo, 'nope'), undefined)
  assert.equal(branchTicket(repo, 'constructor'), undefined)
})

test('diffStatuses: a first sight is a baseline; another status is a change; the same id under a new name is a rename', () => {
  const seen = new Map([
    ['A-1', { status: 'Todo', statusId: 's1' }],
    ['A-2', { status: 'Todo', statusId: 's1' }],
    ['A-3', { status: 'Todo' }],
    ['A-4', { status: 'Todo', statusId: 's1' }]
  ])
  const answer = {
    'A-1': { status: 'In Review', statusId: 's2' },
    'A-2': { status: 'To do', statusId: 's1' },
    'A-3': { status: 'Done' },
    'A-4': { status: 'Todo', statusId: 's9' },
    'A-5': { status: 'Todo', statusId: 's1' }
  }
  const r = diffStatuses(seen, answer, ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'])
  assert.deepEqual(r.changes, [{ ticketId: 'A-1', from: 'Todo', to: 'In Review' }, { ticketId: 'A-3', from: 'Todo', to: 'Done' }])
  assert.deepEqual([...r.seen], [['A-1', answer['A-1']], ['A-2', answer['A-2']], ['A-3', answer['A-3']], ['A-4', answer['A-4']], ['A-5', answer['A-5']]])
  assert.equal(seen.get('A-1').status, 'Todo', 'the old map is left as it was')
})

test('diffStatuses: left out of the answer, not asked, or no status name: forgotten; each asked id counts once', () => {
  const seen = new Map([['A-1', { status: 'Todo' }], ['A-2', { status: 'Todo' }], ['A-3', { status: 'Todo' }], ['A-4', { status: 'Todo' }]])
  const answer = { 'A-2': { status: 'Done' }, 'A-3': { status: '' }, 'A-4': 'Done', 'A-9': { status: 'Done' } }
  const r = diffStatuses(seen, answer, ['A-1', 'A-3', 'A-4', 'A-4'])
  assert.deepEqual([[...r.seen], r.changes], [[], []], 'A-2 was answered but not asked; A-9 neither seen nor asked')
  const twice = diffStatuses(new Map([['A-2', { status: 'Todo' }]]), { 'A-2': { status: 'Done' } }, ['A-2', 'A-2'])
  assert.deepEqual(twice.changes, [{ ticketId: 'A-2', from: 'Todo', to: 'Done' }])
  assert.deepEqual([...diffStatuses(seen, null, ['A-1']).seen], [], 'no answer at all: everything forgotten')
  assert.deepEqual([...diffStatuses(new Map(), { 'A-1': { status: 'Todo', statusId: 7 } }, ['A-1']).seen], [['A-1', { status: 'Todo' }]], 'a status id that is not text is dropped')
})

// ---- The watch (Task 5) ----

const TODO = { status: 'Todo', statusId: 's-todo' }
const REVIEW = { status: 'In Review', statusId: 's-review' }
const DONE = { status: 'Done', statusId: 's-done' }
const coded = (code, message) => Object.assign(new Error(message), { code })
const flush = () => new Promise((resolve) => setImmediate(resolve))
const ticketProvider = (id, owns) => ({ id, hint: `a ${id} ticket`, owns, parse: () => null, label: (t) => t, url: () => null })
const TRACK = ticketProvider('track', (t) => /^ENG-\d+$/.test(t))
const NUMBERED = ticketProvider('numbered', (t) => /^\d+$/.test(t))

/** A project (p1 by default) with one repository: each branch links its ticket and is checked out in worktree w-<branch> */
function projectLinking(links, id = 'p1') {
  const branches = Object.keys(links)
  return {
    id, name: id, settings: {}, globalSessions: [],
    repositories: [{
      id: 'r1', name: 'app', path: '/app',
      branchData: Object.fromEntries(branches.map((b) => [b, { ticket: links[b] }])),
      worktrees: branches.map((b) => wt(`w-${b}`, b))
    }]
  }
}

/** A tracker's writer: answers the asked tickets it has a status for; with `fail` set it throws that */
function tracker(statuses, id = 'track') {
  const w = {
    id, statuses, asked: [], signals: [], fail: undefined,
    async statusesOf(ids, signal) {
      w.asked.push([...ids])
      w.signals.push(signal)
      if (w.fail) throw w.fail
      return Object.fromEntries(ids.filter((i) => Object.hasOwn(w.statuses, i)).map((i) => [i, w.statuses[i]]))
    }
  }
  return w
}

/** A tracker whose answer waits for release(); an abort rejects it */
function slowTracker(id = 'track') {
  const w = {
    id, calls: [], release: () => {},
    statusesOf(ids, signal) {
      w.calls.push(signal)
      return new Promise((resolve, reject) => {
        w.release = () => resolve({ 'ENG-7': TODO })
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true })
      })
    }
  }
  return w
}

function make({ projects = [projectLinking({ 'feature/a': 'ENG-7', 'feature/c': 'ENG-8' })], providers = [TRACK], writers = [], listening = () => true, tickMs, failOn, more = {} } = {}) {
  const t = { clock: 1_000_000, projects, providers, writers, events: [], problems: [], logged: [], jobs: [] }
  t.watch = createTicketWatch({
    projects: { all: () => t.projects },
    plugins: { ticketProviders: () => t.providers, ticketWriters: () => t.writers, pluginName: (id) => ({ track: 'Tracker', numbered: 'Numbers' })[id] },
    listening,
    onChange: (e) => {
      t.events.push(e)
      if (e.ticketId === failOn) throw new Error('router down')
    },
    setProblem: (projectId, text) => t.problems.push([projectId, text]),
    now: () => t.clock,
    log: (m) => t.logged.push(m),
    schedule: (fn, ms) => {
      const job = { fn, ms, cancelled: false, cancel: () => { job.cancelled = true } }
      t.jobs.push(job)
      return job
    },
    ...(tickMs !== undefined ? { tickMs } : {}),
    ...more
  })
  return t
}
const ev = (ticketId, from, to, byWorkflow = false, projectId = 'p1') => ({ projectId, ticketId, from, to, byWorkflow })

test('the watch: a first read is a baseline; a new status is one change; an unchanged one is none', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const t = make({ writers: [track] })
  await t.watch.tick()
  assert.deepEqual([track.asked, t.events], [[['ENG-7', 'ENG-8']], []])
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review')])
  await t.watch.tick()
  assert.equal(t.events.length, 1, 'the next tick fires nothing')
  assert.ok(track.signals.every((s) => s instanceof AbortSignal && !s.aborted), 'every read gets a live signal')
})

test('the watch: a renamed status (same id) is no change; A → B → C between two reads is one change, A → C', async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  await t.watch.tick()
  track.statuses['ENG-7'] = { status: 'To do', statusId: 's-todo' }
  await t.watch.tick()
  assert.deepEqual(t.events, [])
  track.statuses['ENG-7'] = REVIEW
  track.statuses['ENG-7'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'To do', 'Done')])
})

test('the watch: a ticket left out of the answer, or unlinked, is forgotten (its return is a baseline); one read and one change for a ticket two worktrees link', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const project = projectLinking({ 'feature/a': 'ENG-7', 'feature/b': 'ENG-7', 'feature/c': 'ENG-8' })
  const t = make({ projects: [project], writers: [track] })
  await t.watch.tick()
  assert.deepEqual(track.asked, [['ENG-7', 'ENG-8']], 'ENG-7 is asked once')
  // Left out: forgotten; back with another status: a baseline
  delete track.statuses['ENG-8']
  await t.watch.tick()
  track.statuses['ENG-8'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [])
  // Unlinked: not asked, forgotten; relinked after a change: a baseline
  delete project.repositories[0].branchData['feature/c'].ticket
  await t.watch.tick()
  assert.deepEqual(track.asked.at(-1), ['ENG-7'])
  track.statuses['ENG-8'] = REVIEW
  project.repositories[0].branchData['feature/c'].ticket = 'ENG-8'
  await t.watch.tick()
  assert.deepEqual(t.events, [])
  // Two worktrees link ENG-7: one change (the router starts a run on each)
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review')])
})

test('the watch: only projects with a listening workflow are read; a pause in listening makes the next read a baseline', async () => {
  const track = tracker({ 'ENG-7': TODO })
  let on = new Set()
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' }), projectLinking({ 'feature/a': 'ENG-7' }, 'p2')], writers: [track], listening: (id) => on.has(id) })
  await t.watch.tick()
  assert.deepEqual(track.asked, [], 'nothing listens: nothing is read')
  on = new Set(['p1'])
  await t.watch.tick()
  assert.equal(track.asked.length, 1, 'p1 only')
  track.statuses['ENG-7'] = REVIEW
  on = new Set()
  await t.watch.tick()
  on = new Set(['p1'])
  await t.watch.tick()
  assert.deepEqual(t.events, [], 'the change made while nothing listened fires nothing')
  track.statuses['ENG-7'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'In Review', 'Done')])
  const t2 = make({ writers: [tracker({})], listening: () => { throw new Error('gone') } })
  await t2.watch.tick()
  assert.deepEqual(t2.writers[0].asked, [], 'a listening() that throws counts as not listening')
})

test('the watch: tickets go to the provider that owns them; a writer without statusesOf, and an unowned ticket, are skipped', async () => {
  const project = projectLinking({ 'feature/a': 'ENG-7', 'feature/n': '42', 'feature/z': 'zzz' })
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [project], providers: [TRACK, NUMBERED], writers: [track, { id: 'numbered', setStatus: async () => ({}) }] })
  await t.watch.tick()
  assert.deepEqual(track.asked, [['ENG-7']])
  const numbers = tracker({ 42: TODO }, 'numbered')
  t.writers = [track, numbers]
  await t.watch.tick()
  assert.deepEqual(numbers.asked, [['42']])
  numbers.statuses[42] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('42', 'Todo', 'Done')])
})

test('the watch: a change to the status a workflow wrote (within 10 minutes) is byWorkflow, once', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const t = make({ writers: [track] })
  await t.watch.tick()
  t.watch.noteWrite('p1', 'ENG-7', 'In Review')
  t.watch.noteWrite('p1', 'ENG-8', 'Done')
  track.statuses['ENG-7'] = REVIEW
  track.statuses['ENG-8'] = REVIEW
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review', true), ev('ENG-8', 'Todo', 'In Review', false)])
  // ENG-7's note is used up
  track.statuses['ENG-7'] = TODO
  await t.watch.tick()
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  assert.deepEqual(t.events.slice(2), [ev('ENG-7', 'In Review', 'Todo'), ev('ENG-7', 'Todo', 'In Review')])
  // ENG-8's note (Done) still counts until it is 10 minutes old
  t.clock += NOTE_WRITE_MS - 1
  track.statuses['ENG-8'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events.at(-1), ev('ENG-8', 'In Review', 'Done', true))
  // A note 10 minutes old doesn't
  t.watch.noteWrite('p1', 'ENG-8', 'Todo')
  t.clock += NOTE_WRITE_MS
  track.statuses['ENG-8'] = TODO
  await t.watch.tick()
  assert.deepEqual(t.events.at(-1), ev('ENG-8', 'Done', 'Todo', false))
})

test('the watch: a write is noted before it is made, so a read between the provider applying it and its answer reads byWorkflow; its handle settles or takes the note back', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO, 'ENG-9': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7', 'feature/b': 'ENG-8', 'feature/c': 'ENG-9' })], writers: [track] })
  await t.watch.tick()
  // ENG-7: applied, read, and only then answered
  const seven = t.watch.noteWrite('p1', 'ENG-7', 'In Review')
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  seven.done('In Review')
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review', true)])
  // ENG-8: the write failed (or changed nothing): taken back
  t.watch.noteWrite('p1', 'ENG-8', 'Done').done(null)
  // ENG-9: the provider set another name than the one asked: the note reads it
  t.watch.noteWrite('p1', 'ENG-9', 'done').done('Done')
  track.statuses['ENG-8'] = DONE
  track.statuses['ENG-9'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events.slice(1), [ev('ENG-8', 'Todo', 'Done', false), ev('ENG-9', 'Todo', 'Done', true)])
  // A handle whose note a later write replaced leaves the later one
  const first = t.watch.noteWrite('p1', 'ENG-8', 'Todo')
  t.watch.noteWrite('p1', 'ENG-8', 'Todo')
  first.done(null)
  track.statuses['ENG-8'] = TODO
  await t.watch.tick()
  assert.deepEqual(t.events.at(-1), ev('ENG-8', 'Done', 'Todo', true))
})

test("the watch: a settled note a later read doesn't use up is stale and goes (a move back to its status is someone else's); a note still in flight stays", async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7', 'feature/b': 'ENG-8' })], writers: [track] })
  await t.watch.tick()
  // ENG-7: written In Review, then moved on to Done before the watch read it: one change, Todo → Done
  t.watch.noteWrite('p1', 'ENG-7', 'In Review').done('In Review')
  track.statuses['ENG-7'] = DONE
  // ENG-8: a write still going while a read shows the old status
  const eight = t.watch.noteWrite('p1', 'ENG-8', 'In Review')
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'Done', false)])
  // Someone moves ENG-7 back to In Review within the 10 minutes: not the workflow's
  track.statuses['ENG-7'] = REVIEW
  track.statuses['ENG-8'] = REVIEW
  eight.done('In Review')
  await t.watch.tick()
  assert.deepEqual(t.events.slice(1), [ev('ENG-7', 'Done', 'In Review', false), ev('ENG-8', 'Todo', 'In Review', true)])
  // A settled note whose ticket a read finds already there (its first sight, a baseline) goes too
  const t2 = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [tracker({ 'ENG-7': REVIEW })] })
  t2.watch.noteWrite('p1', 'ENG-7', 'In Review').done('In Review')
  await t2.watch.tick()
  t2.writers[0].statuses['ENG-7'] = TODO
  await t2.watch.tick()
  t2.writers[0].statuses['ENG-7'] = REVIEW
  await t2.watch.tick()
  assert.deepEqual(t2.events, [ev('ENG-7', 'In Review', 'Todo'), ev('ENG-7', 'Todo', 'In Review', false)])
})

test('the watch: a write that settles while a read is going (the read started first) keeps its note, though that read shows the old status; the next read\'s change is byWorkflow', async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  await t.watch.tick()
  // The next read waits; it answers what the provider had when it started (Todo)
  let release
  const plain = track.statusesOf
  track.statusesOf = (ids, signal) => new Promise((resolve) => {
    release = () => resolve({ 'ENG-7': TODO })
  })
  const reading = t.watch.tick()
  await flush()
  assert.equal(typeof release, 'function', 'the read started')
  // Meanwhile the write lands and its answer comes back
  t.watch.noteWrite('p1', 'ENG-7', 'In Review').done('In Review')
  release()
  await reading
  assert.deepEqual(t.events, [])
  track.statusesOf = plain
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review', true)])
})

test("the watch: no key is the listening workflows' problem at once, told once; nothing fires and what was seen is kept", async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  await t.watch.tick()
  const noKey = 'Tracker has no API key: add it in Settings → Plugins → Tracker'
  track.fail = coded('NOT_CONFIGURED', noKey)
  track.statuses['ENG-7'] = REVIEW
  await t.watch.tick()
  await t.watch.tick()
  assert.deepEqual([t.problems, t.events], [[['p1', noKey]], []])
  track.fail = undefined
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'In Review')], 'compared with the status read before the failures')
  track.fail = coded('NOT_CONFIGURED', noKey)
  await t.watch.tick()
  assert.equal(t.problems.length, 2, 'after a good read the same problem is told again')
})

test('the watch: other failures skip the provider; the 5th in a row is the problem, after its name; a good read resets the count', async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  track.fail = coded('UPSTREAM', 'socket hang up')
  for (let i = 1; i < FAILS_BEFORE_PROBLEM; i++) await t.watch.tick()
  assert.deepEqual(t.problems, [])
  await t.watch.tick()
  assert.deepEqual(t.problems, [['p1', 'Tracker: socket hang up']])
  await t.watch.tick()
  assert.equal(t.problems.length, 1, 'not again while the text is the same')
  track.fail = coded('UPSTREAM', "Tracker didn't answer in 15 s")
  await t.watch.tick()
  assert.deepEqual(t.problems.at(-1), ['p1', "Tracker didn't answer in 15 s"], 'a message that starts with the name keeps it once')
  assert.equal(t.logged.filter((m) => m.includes('socket hang up')).length, 1, 'a run of failures is logged once')
  track.fail = undefined
  await t.watch.tick()
  track.fail = new Error('socket hang up')
  for (let i = 1; i < FAILS_BEFORE_PROBLEM; i++) await t.watch.tick()
  assert.equal(t.problems.length, 2, 'counting afresh')
  await t.watch.tick()
  assert.deepEqual(t.problems.at(-1), ['p1', 'Tracker: socket hang up'])
  const odd = tracker({})
  odd.statusesOf = async () => 'nope'
  const t2 = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [odd] })
  for (let i = 0; i < FAILS_BEFORE_PROBLEM; i++) await t2.watch.tick()
  assert.deepEqual(t2.problems, [['p1', "Tracker: its answer isn't a list of statuses"]])
})

test('the watch: a tick while one runs returns at once; stop() aborts the read and fires nothing; a tick after stop reads nothing', async () => {
  const slow = slowTracker()
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [slow] })
  const first = t.watch.tick()
  await flush()
  await t.watch.tick()
  assert.equal(slow.calls.length, 1, 'not overlapped')
  slow.release()
  await first
  const second = t.watch.tick()
  await flush()
  t.watch.stop()
  assert.equal(slow.calls[1].aborted, true)
  await second
  assert.deepEqual([t.events, t.problems], [[], []], 'an abort is no failure')
  await t.watch.tick()
  assert.equal(slow.calls.length, 2)
})

test('the watch: forgetProject aborts its read and drops what it saw and its notes', async () => {
  const track = tracker({ 'ENG-7': TODO })
  const slow = slowTracker()
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  await t.watch.tick()
  t.watch.noteWrite('p1', 'ENG-7', 'Done')
  t.writers = [slow]
  const running = t.watch.tick()
  await flush()
  t.watch.forgetProject('p1')
  assert.equal(slow.calls[0].aborted, true)
  await running
  t.writers = [track]
  track.statuses['ENG-7'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [], 'a baseline again')
  track.statuses['ENG-7'] = TODO
  await t.watch.tick()
  track.statuses['ENG-7'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events.at(-1), ev('ENG-7', 'Todo', 'Done', false), 'its note went too')
})

test('the watch: start() reads at once, then every tickMs (default a minute); a second start is ignored; stop() cancels', async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track], tickMs: 5000 })
  t.watch.start()
  await flush()
  assert.deepEqual([track.asked.length, t.jobs.map((j) => j.ms)], [1, [5000]])
  t.watch.start()
  assert.equal(t.jobs.length, 1)
  t.jobs[0].fn()
  await flush()
  assert.deepEqual([track.asked.length, t.jobs.length], [2, 2])
  t.watch.stop()
  assert.deepEqual(t.jobs.map((j) => j.cancelled), [false, true])
  const d = make({ writers: [tracker({})] })
  d.watch.start()
  assert.equal(d.jobs[0].ms, TICKET_WATCH_MS)
  assert.equal(TICKET_WATCH_MS, 60_000)
  d.watch.stop()
})

test('the watch: an onChange that throws is logged; the other changes still go', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const t = make({ writers: [track], failOn: 'ENG-7' })
  await t.watch.tick()
  track.statuses['ENG-7'] = DONE
  track.statuses['ENG-8'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events.map((e) => e.ticketId), ['ENG-7', 'ENG-8'])
  assert.match(t.logged.at(-1), /ENG-7 in project p1 did not reach the router: router down/)
})

// ---- Follow-ups (review of Tasks 4 and 5) ----

test('diffStatuses: only one side with a status id and another name is a change; an array answer holds no ticket', () => {
  const seen = new Map([['ENG-7', { status: 'Todo' }], ['ENG-8', { status: 'Todo', statusId: 's-todo' }]])
  const { changes } = diffStatuses(seen, { 'ENG-7': { status: 'To do', statusId: 's-todo' }, 'ENG-8': { status: 'To do' } }, ['ENG-7', 'ENG-8'])
  assert.deepEqual(changes, [{ ticketId: 'ENG-7', from: 'Todo', to: 'To do' }, { ticketId: 'ENG-8', from: 'Todo', to: 'To do' }])
  assert.equal(diffStatuses(seen, [{ status: 'Done' }], ['0']).seen.size, 0)
  assert.equal(diffStatuses(seen, { 'eng-7': DONE }, ['ENG-7']).seen.size, 0, 'ids are compared exactly as linked')
})

test('the watch: a project forgotten while another is read is not read in that tick', async () => {
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' }), projectLinking({ 'feature/a': 'ENG-8' }, 'p2')] })
  const asked = []
  t.writers = [{
    id: 'track',
    async statusesOf(ids) {
      asked.push([...ids])
      if (asked.length === 1) t.watch.forgetProject('p2')
      return { 'ENG-7': TODO, 'ENG-8': TODO }
    }
  }]
  await t.watch.tick()
  assert.deepEqual([asked, t.events], [[['ENG-7']], []])
  await t.watch.tick()
  assert.deepEqual(asked.slice(1), [['ENG-7'], ['ENG-8']], 'the next tick reads it again')
})

test('the watch: a read that never settles and ignores its signal times out as a failure; stop() releases one too', async () => {
  const stuck = { id: 'track', signals: [], statusesOf(ids, signal) { stuck.signals.push(signal); return new Promise(() => {}) } }
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [stuck], more: { readTimeoutMs: 10 } })
  for (let i = 0; i < FAILS_BEFORE_PROBLEM; i++) await t.watch.tick()
  assert.equal(stuck.signals.length, FAILS_BEFORE_PROBLEM, 'every tick read again: none was held')
  assert.ok(stuck.signals.every((s) => s.aborted))
  assert.deepEqual(t.problems, [['p1', "Tracker: didn't answer in 1 s"]])
  const t2 = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [stuck] })
  const ticking = t2.watch.tick()
  await flush()
  t2.watch.stop()
  await ticking
  assert.deepEqual(t2.problems, [])
  assert.equal(readTimeoutMsFor(60_000), 120_000)
  assert.equal(readTimeoutMsFor(1000), 30_000)
})

test("the watch: an array answer is a failure, not every ticket gone: what was seen is kept", async () => {
  const track = tracker({ 'ENG-7': TODO })
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track] })
  await t.watch.tick()
  const good = track.statusesOf
  track.statusesOf = async () => []
  for (let i = 0; i < FAILS_BEFORE_PROBLEM; i++) await t.watch.tick()
  assert.deepEqual(t.problems, [['p1', "Tracker: its answer isn't a list of statuses"]])
  track.statusesOf = good
  track.statuses['ENG-7'] = DONE
  await t.watch.tick()
  assert.deepEqual(t.events, [ev('ENG-7', 'Todo', 'Done')])
})

test('the watch: an onChange whose promise rejects is logged; the other changes still go', async () => {
  const track = tracker({ 'ENG-7': TODO, 'ENG-8': TODO })
  const events = []
  const t = make({ writers: [track], more: { onChange: (e) => { events.push(e.ticketId); return e.ticketId === 'ENG-7' ? Promise.reject(new Error('router down')) : Promise.resolve() } } })
  await t.watch.tick()
  track.statuses['ENG-7'] = DONE
  track.statuses['ENG-8'] = DONE
  await t.watch.tick()
  await flush()
  assert.deepEqual(events, ['ENG-7', 'ENG-8'])
  assert.match(t.logged.at(-1), /ENG-7 in project p1 did not reach the router: router down/)
})

test('the watch: a problem already told is told again when a workflow starts listening, not when one stops', async () => {
  let ids = ['w1']
  const track = tracker({ 'ENG-7': TODO })
  track.fail = coded('NOT_CONFIGURED', 'Tracker has no API key')
  const t = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track], more: { listeners: () => ids } })
  await t.watch.tick()
  await t.watch.tick()
  assert.equal(t.problems.length, 1)
  ids = ['w1', 'w2']
  await t.watch.tick()
  await t.watch.tick()
  assert.equal(t.problems.length, 2, 'w2 is told')
  ids = ['w2']
  await t.watch.tick()
  assert.equal(t.problems.length, 2, 'one stopping is no news')
  ids = ['w2', 'w3']
  await t.watch.tick()
  assert.equal(t.problems.length, 3)
  const t2 = make({ projects: [projectLinking({ 'feature/a': 'ENG-7' })], writers: [track], more: { listeners: () => { throw new Error('gone') } } })
  await t2.watch.tick()
  await t2.watch.tick()
  assert.equal(t2.problems.length, 1, 'a listeners() that throws: told once per text')
})
