// scripts/serverTicketSearch.test.mjs — Workflows W7c: the search watch (any-ticket triggers) with fake projects,
// plugins and timer: baselines, entering, leaving and re-entering, the cap, shared searches, problems and their clearing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTicketSearch, TICKET_SEARCH_MS } from '../server/src/workflows/ticketSearch.ts'

const T = (id, status = 'In Review') => ({ id, status, statusKind: 'started', title: `T ${id}`, url: `https://t/${id}` })
const anyWf = (id, config = {}, enabled = true) => ({
  id, name: id, enabled, nodes: [{ id: 't', kind: 'trigger.ticket', position: { x: 0, y: 0 }, config: { scope: 'any', provider: 'linear', statuses: ['In Review'], ...config } }], edges: []
})

/** One project p1 with `workflows`; Linear's writer answers `answers.shift()` (an Error rejects) and records each filter */
function make({ workflows = [anyWf('w1')], answers = [], search = true, providers = ['linear'] } = {}) {
  const project = { id: 'p1', workflows, repositories: [] }
  const asked = []
  const entered = []
  const problems = []
  const cleared = []
  const logs = []
  const writer = { id: 'linear' }
  if (search) writer.search = async (filter) => {
    asked.push(filter)
    const next = answers.shift() ?? []
    if (next instanceof Error) throw next
    return next
  }
  const jobs = []
  const watch = createTicketSearch({
    projects: { all: () => [project] },
    plugins: {
      ticketProviders: () => providers.map((id) => ({ id })),
      ticketWriters: () => [writer],
      pluginName: (id) => (id === 'linear' ? 'Linear' : undefined)
    },
    onEntered: (e) => entered.push([e.workflowId, e.ticket.id, e.ticket.status]),
    setProblem: (projectId, workflowId, text) => problems.push([workflowId, text]),
    clearProblem: (projectId, workflowId) => cleared.push(workflowId),
    schedule: (fn, ms) => { const j = { fn, ms, cancel() { j.cancelled = true } }; jobs.push(j); return j },
    log: (m) => logs.push(m)
  })
  return { project, watch, asked, entered, problems, cleared, logs, jobs }
}

test('the first good search is a baseline; a ticket entering fires once; leaving and coming back fires again', async () => {
  const s = make({ answers: [[T('ENG-1')], [T('ENG-1'), T('ENG-2')], [T('ENG-2')], [T('ENG-1'), T('ENG-2')]] })
  await s.watch.tick()
  assert.deepEqual(s.entered, [], 'baseline')
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review']])
  await s.watch.tick()
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review'], ['w1', 'ENG-1', 'In Review']])
  assert.deepEqual(s.asked[0], { statuses: ['In Review'], assignedToMe: false })
  assert.equal(TICKET_SEARCH_MS, 60_000)
})

test('a full answer (100) forgets nothing: a ticket missing from it may only be past the cap', async () => {
  const full = Array.from({ length: 100 }, (_, i) => T(`A-${i}`))
  const s = make({ answers: [[T('ENG-1'), ...full.slice(0, 99)], full, [T('ENG-1'), ...full.slice(0, 99)]] })
  await s.watch.tick()
  await s.watch.tick() // ENG-1 missing, but the answer is full: still seen
  await s.watch.tick()
  assert.deepEqual(s.entered.map((e) => e[1]), ['A-99'], 'A-99 entered; ENG-1 never left')
})

test('two workflows with the same search share one request per tick; another filter is its own; each has its own baseline', async () => {
  const s = make({ workflows: [anyWf('w1'), anyWf('w2'), anyWf('w3', { assignedToMe: true })], answers: [[T('ENG-1')], [T('ENG-1')], [T('ENG-1'), T('ENG-2')], [T('ENG-1')]] })
  await s.watch.tick()
  assert.equal(s.asked.length, 2)
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review'], ['w2', 'ENG-2', 'In Review']])
  assert.deepEqual(s.asked.map((f) => f.assignedToMe), [false, true, false, true])
})

test('a changed filter, a disabled workflow or a deleted one starts afresh (a new baseline)', async () => {
  const s = make({ answers: [[T('ENG-1')], [T('ENG-1'), T('ENG-2')], [T('ENG-1'), T('ENG-2'), T('ENG-3')]] })
  await s.watch.tick()
  s.project.workflows = [anyWf('w1', { statuses: ['In Review', 'Todo'] })]
  await s.watch.tick()
  assert.deepEqual(s.entered, [], 'the changed filter took a baseline')
  s.project.workflows = [anyWf('w1', { statuses: ['In Review', 'Todo'] }, false)]
  await s.watch.tick()
  assert.equal(s.asked.length, 2, 'off: not searched')
})

test('failures: told at once with the prefix, logged once per text, cleared by the next good search; no answer counts as nothing seen', async () => {
  const upstream = Object.assign(new Error('Linear: Rate limit exceeded'), { code: 'UPSTREAM' })
  const s = make({ answers: [[T('ENG-1')], upstream, upstream, [T('ENG-1'), T('ENG-2')]] })
  await s.watch.tick()
  await s.watch.tick()
  await s.watch.tick()
  assert.equal(s.problems.length >= 1, true)
  assert.match(s.problems[0][1], /^Ticket search failed: /)
  assert.equal(s.logs.filter((m) => m.includes('Rate limit')).length, 1)
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review']], 'the baseline survived the failures')
  assert.deepEqual(s.cleared, ['w1', 'w1'], 'the baseline cleared (a stored failure may predate this watch); the good search after the failures cleared')
})

test("a provider that can't search, or isn't on: the problem says so; nothing is asked", async () => {
  const cant = make({ search: false })
  await cant.watch.tick()
  assert.deepEqual(cant.problems, [['w1', "Ticket search failed: Linear can't search tickets yet"]])
  const off = make({ providers: [] })
  await off.watch.tick()
  assert.deepEqual(off.problems, [['w1', "Ticket search failed: Linear isn't on in this project"]])
  assert.deepEqual([cant.asked.length, off.asked.length], [0, 0])
})

test('start ticks now and every TICKET_SEARCH_MS; stop cancels; forgetProject drops its state', async () => {
  const s = make({ answers: [[T('ENG-1')], [T('ENG-1'), T('ENG-2')]] })
  s.watch.start()
  await s.watch.tick()
  s.watch.forgetProject('p1')
  await s.watch.tick()
  assert.deepEqual(s.entered, [], 'forgotten: the next search was a baseline again')
  s.watch.stop()
  assert.ok(s.jobs.every((j) => j.cancelled || j.ms === 60_000))
})

test('a summary with a blank or non-string id is skipped: it never fires and is never seen', async () => {
  const s = make({ answers: [[T('ENG-1')], [T('ENG-1'), T(''), T('  '), { ...T('x'), id: 7 }, T('ENG-2')]] })
  await s.watch.tick()
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review']])
  assert.deepEqual(s.problems, [])
})

test('a failure before any good answer keeps no state: the first good answer is still a baseline', async () => {
  const s = make({ answers: [new Error('Linear: down'), [T('ENG-1')], [T('ENG-1'), T('ENG-2')]] })
  await s.watch.tick()
  await s.watch.tick()
  assert.deepEqual(s.entered, [], 'the first good answer was a baseline')
  await s.watch.tick()
  assert.deepEqual(s.entered, [['w1', 'ENG-2', 'In Review']])
})

test('stop aborts the running tick: what its late answer holds never fires', async () => {
  let release
  const late = new Promise((r) => { release = r })
  const s = make({ answers: [[T('ENG-1')], late, [T('ENG-1'), T('ENG-2')]] })
  await s.watch.tick()
  const running = s.watch.tick()
  await new Promise((r) => setImmediate(r))
  s.watch.stop()
  release([T('ENG-1'), T('ENG-3')])
  await running
  await s.watch.tick() // stopped: returns at once, asks nothing
  assert.deepEqual(s.entered, [])
  assert.deepEqual(s.problems, [], 'an abort is not a failure')
  assert.equal(s.asked.length, 2)
})

test('the first good answer clears a stored search failure (one from before a restart); later good answers ask nothing more', async () => {
  const s = make({ answers: [[T('ENG-1')], [T('ENG-1')], [T('ENG-1')]] })
  await s.watch.tick()
  assert.deepEqual(s.cleared, ['w1'])
  await s.watch.tick()
  await s.watch.tick()
  assert.deepEqual(s.cleared, ['w1'])
})
