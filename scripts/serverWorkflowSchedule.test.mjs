// scripts/serverWorkflowSchedule.test.mjs — workflows' schedule triggers (W3a, server/src/workflows/schedule.ts):
// the tick plan shared with automations, the schedule state a save keeps or resets, slots fired through the
// router, missed slots and their answer. A fake router and clock; nothing waits on a real timer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TopicHub } from '../server/src/topicHub.ts'
import { ProjectState } from '../server/src/projects/state.ts'
import { dispatchV2 } from '../server/src/v2.ts'
import { createWorkflowSchedule, planWorkflowTick, withScheduleState } from '../server/src/workflows/schedule.ts'

const HOUR = 3_600_000
const MIN = 60_000
const T0 = Date.UTC(2026, 0, 5, 9, 0)
const HOURLY = { cron: '0 * * * *', timeZone: 'UTC' }
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const wf = (id, over = {}, config = HOURLY) => ({
  id, name: id, enabled: true, version: 1, inputs: [], nodes: [node('t', 'trigger.schedule', config), node('end', 'logic.end')],
  edges: [{ id: 'e1', from: { node: 't', port: 'next' }, to: { node: 'end' } }], settings: { concurrency: 'skip' }, createdAt: 0, updatedAt: 0, ...over
})

test('planWorkflowTick: an on-time slot is due, late ones are missed, as automations plan them', () => {
  const entry = { id: 'w1', enabled: true, ...HOURLY, lastSlot: T0 - MIN }
  assert.deepEqual(planWorkflowTick([entry], T0 + 30_000), { updates: [{ id: 'w1', lastSlot: T0, missed: null }], due: [{ id: 'w1', slot: T0 }] })
  // At most 2 minutes late still runs; a moment later it is missed
  assert.deepEqual(planWorkflowTick([entry], T0 + 2 * MIN).due, [{ id: 'w1', slot: T0 }])
  assert.deepEqual(planWorkflowTick([entry], T0 + 2 * MIN + 1), { updates: [{ id: 'w1', lastSlot: T0, missed: { since: T0, count: 1 } }], due: [] })
  assert.deepEqual(planWorkflowTick([entry], T0 + 3 * HOUR + 10 * MIN), { updates: [{ id: 'w1', lastSlot: T0 + 3 * HOUR, missed: { since: T0, count: 4 } }], due: [] })
  assert.deepEqual(planWorkflowTick([{ ...entry, missed: { since: T0 - HOUR, count: 1 } }], T0 + 3 * HOUR + 10 * MIN).updates[0].missed, { since: T0 - HOUR, count: 5 })
  assert.deepEqual(planWorkflowTick([{ ...entry, enabled: false }, { ...entry, id: 'w2', timeZone: 'Mars/Base' }], T0 + 30_000), { updates: [], due: [] })
})

test('withScheduleState: a new or re-enabled schedule, or a changed cron or time zone, starts from now; other saves keep it', () => {
  const now = T0 + 10 * MIN
  const fresh = withScheduleState(undefined, wf('w1'), now)
  assert.deepEqual([fresh.scheduleState, fresh.nextRunAt, 'missed' in fresh], [{ lastSlot: now }, T0 + HOUR, false])
  const stored = { ...wf('w1'), scheduleState: { lastSlot: T0 }, missed: { since: T0 - HOUR, count: 1 }, nextRunAt: T0 + HOUR }
  const kept = withScheduleState(stored, { ...wf('w1'), name: 'Renamed' }, now)
  assert.deepEqual([kept.scheduleState, kept.missed, kept.nextRunAt], [{ lastSlot: T0 }, { since: T0 - HOUR, count: 1 }, T0 + HOUR])
  const changed = withScheduleState(stored, wf('w1', {}, { cron: '30 * * * *', timeZone: 'UTC' }), now)
  assert.deepEqual([changed.scheduleState, 'missed' in changed, changed.nextRunAt], [{ lastSlot: now }, false, T0 + 30 * MIN])
  const reenabled = withScheduleState({ ...stored, enabled: false }, wf('w1'), now)
  assert.deepEqual([reenabled.scheduleState, 'missed' in reenabled], [{ lastSlot: now }, false])
  for (const off of [wf('w1', { enabled: false }), { ...wf('w1'), nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')] }]) {
    const s = withScheduleState(stored, { ...off, scheduleState: { lastSlot: 1 }, nextRunAt: 2, missed: { since: 1, count: 1 } }, now)
    for (const key of ['scheduleState', 'nextRunAt', 'missed']) assert.equal(key in s, false, key)
  }
})

/** In-memory workflows of project p1, a fake router, a clock */
function setup(workflows, { refuse = false } = {}) {
  const state = { workflows }
  const fired = []
  let clock = T0
  const schedule = createWorkflowSchedule({
    workflows: () => [{ projectId: 'p1', workflows: state.workflows }],
    save: (projectId, change) => { assert.equal(projectId, 'p1'); change(state.workflows) },
    router: { fire: async (e) => { fired.push(e); return refuse ? { started: [], refused: [{ workflowId: e.workflowId, text: 'no' }] } : { started: ['run'], refused: [] } } },
    now: () => clock,
    log: () => {}
  })
  return { schedule, state, fired, at: (ms) => (clock = ms), w: (id) => state.workflows.find((x) => x.id === id) }
}

test('check: a fresh schedule starts counting from now; an on-time slot fires through the router and moves on', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 - MIN } }), wf('fresh'), wf('off', { enabled: false })])
  s.at(T0 + 30_000)
  await s.schedule.check()
  assert.deepEqual(s.fired, [{ kind: 'schedule', projectId: 'p1', workflowId: 'w1', slot: T0 }])
  assert.deepEqual([s.w('w1').scheduleState, s.w('w1').nextRunAt], [{ lastSlot: T0 }, T0 + HOUR])
  assert.deepEqual([s.w('fresh').scheduleState, s.w('fresh').nextRunAt], [{ lastSlot: T0 + 30_000 }, T0 + HOUR])
  assert.equal('scheduleState' in s.w('off'), false)
  await s.schedule.check()
  assert.equal(s.fired.length, 1, 'a slot fires once')
})

test('check: a refused slot still moves the schedule on (it is not retried)', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 - MIN } })], { refuse: true })
  s.at(T0 + 30_000)
  await s.schedule.check()
  await s.schedule.check()
  assert.deepEqual([s.fired.length, s.w('w1').scheduleState], [1, { lastSlot: T0 }])
})

test('check: slots passed while the server was down are missed, and kept across a restart', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 - MIN } })])
  s.at(T0 + 3 * HOUR + 10 * MIN)
  await s.schedule.check()
  assert.deepEqual([s.fired, s.w('w1').missed, s.w('w1').scheduleState], [[], { since: T0, count: 4 }, { lastSlot: T0 + 3 * HOUR }])
  // A second schedule over the same (saved) workflows: what the restarted server finds
  const again = setup(s.state.workflows)
  again.at(T0 + 3 * HOUR + 20 * MIN)
  await again.schedule.check()
  assert.deepEqual([again.fired, again.w('w1').missed], [[], { since: T0, count: 4 }])
})

test('resolveMissed: runOnce fires the latest missed slot; skip only clears; an unknown workflow is NOT_FOUND', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 + 3 * HOUR }, missed: { since: T0, count: 4 } }), wf('w2', { scheduleState: { lastSlot: T0 }, missed: { since: T0, count: 1 } })])
  await s.schedule.resolveMissed('p1', 'w1', 'runOnce')
  assert.deepEqual([s.fired, 'missed' in s.w('w1')], [[{ kind: 'schedule', projectId: 'p1', workflowId: 'w1', slot: T0 + 3 * HOUR }], false])
  await s.schedule.resolveMissed('p1', 'w2', 'skip')
  assert.deepEqual([s.fired.length, 'missed' in s.w('w2')], [1, false])
  await assert.rejects(s.schedule.resolveMissed('p1', 'nope', 'skip'), { code: 'NOT_FOUND', message: 'No workflow with id "nope"' })
})

test('workflow.resolveMissed: action runOnce or skip; TOOL_ERROR without a schedule', async () => {
  const hub = new TopicHub()
  const projects = new ProjectState({ hub, store: { save() {}, remove() {} }, onSummariesChange() {} }, [
    { id: 'p1', name: 'Demo', settings: {}, globalSessions: [], repositories: [], workflows: [wf('w1', { scheduleState: { lastSlot: T0 }, missed: { since: T0, count: 2 } })] }
  ])
  const fired = []
  const workflowSchedule = createWorkflowSchedule({
    workflows: () => [...projects.all()].map((p) => ({ projectId: p.id, workflows: p.workflows ?? [] })),
    save: (projectId, change) => projects.apply(projectId, (d) => { if (d.workflows) change(d.workflows) }),
    router: { fire: async (e) => (fired.push(e), { started: ['r'], refused: [] }) },
    now: () => T0
  })
  const call = (params, ctx = { hub, projects, workflowSchedule }) => dispatchV2('workflow.resolveMissed', { projectId: 'p1', workflowId: 'w1', ...params }, ctx)
  const bad = await call({ action: 'later' })
  assert.deepEqual([bad.error.code, bad.error.message], ['BAD_REQUEST', 'action must be runOnce or skip'])
  const none = await call({ action: 'skip' }, { hub, projects })
  assert.deepEqual([none.error.code, none.error.message], ['TOOL_ERROR', 'this server runs no workflows'])
  const ok = await call({ action: 'runOnce' })
  assert.deepEqual([ok.ok, ok.result, fired.length, 'missed' in projects.require('p1').workflows[0]], [true, null, 1, false])
})

test('stop: a tick still going fires no further slots, and a check after stop fires none', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 - MIN } }), wf('w2', { scheduleState: { lastSlot: T0 - MIN } })])
  const fired = []
  const stopping = createWorkflowSchedule({
    workflows: () => [{ projectId: 'p1', workflows: s.state.workflows }],
    save: (_p, change) => change(s.state.workflows),
    router: { fire: async (e) => { fired.push(e.workflowId); stopping.stop(); return { started: ['run'], refused: [] } } },
    now: () => T0 + 30_000,
    log: () => {}
  })
  await stopping.check()
  assert.deepEqual(fired, ['w1'], 'the second due slot is not fired once stopped')
  const later = setup([wf('w3', { scheduleState: { lastSlot: T0 - MIN } })])
  later.at(T0 + 30_000)
  later.schedule.start()
  later.schedule.stop()
  const before = later.fired.length
  await later.schedule.check()
  assert.equal(later.fired.length, before, 'a check after stop fires nothing')
})

test('start: works detached from its object (no this), and stop ends the ticking', async () => {
  const s = setup([wf('w1', { scheduleState: { lastSlot: T0 - MIN } })])
  s.at(T0 + 30_000)
  const { start, stop } = s.schedule
  start()
  stop()
  await s.schedule.check()
  assert.deepEqual(s.fired, [{ kind: 'schedule', projectId: 'p1', workflowId: 'w1', slot: T0 }])
})
