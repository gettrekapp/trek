// scripts/serverMcpWorkflowAuthoring.test.mjs — server/src/mcp/workflowAuthoring.ts: the catalog, the full description, the save draft
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeSteps, describeWorkflowFull, prepareDraft } from '../server/src/mcp/workflowAuthoring.ts'
import { NODE_DEFS } from '../src/shared/workflows/registry.ts'
import { STEP_DOCS } from '../src/shared/workflows/stepDocs.ts'

const T = Date.UTC(2026, 11, 7, 9)
const project = (over = {}) => ({
  id: 'p', name: 'P', globalSessions: [], tasks: [],
  repositories: [{ id: 'repo1', name: 'app', path: '/x', worktrees: [] }],
  settings: {
    worktreeTags: [{ id: 't1', name: 'Todo' }], customTags: [{ id: 'c1', name: 'needs-review' }],
    terminalButtons: [{ id: 'b1', label: 'Tests', text: 'npm test' }], globalTerminalButtons: [{ id: 'g1', label: 'Hi', text: 'hi' }],
    sessionTypes: [{ id: 'st1', name: 'Reviewer' }]
  },
  ...over
})
const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const wf = (over = {}) => ({
  id: 'w1', name: 'Tidy', enabled: true, version: 3, createdAt: T, updatedAt: T, inputs: [], settings: { concurrency: 'queue' },
  nodes: [node('t', 'trigger.manual'), node('end', 'logic.end')], edges: [edge('t', 'next', 'end')], ...over
})

test('describeSteps: no kinds is the index of every kind, the rules and the project\'s ids', () => {
  const out = describeSteps(undefined, project())
  assert.equal(out.steps.length, Object.keys(NODE_DEFS).length)
  assert.deepEqual(out.steps[0], { kind: 'trigger.manual', group: 'trigger', label: 'Run by hand', summary: out.steps[0].summary })
  assert.equal(typeof out.rules.graph, 'string')
  assert.deepEqual(out.project, {
    repositories: [{ id: 'repo1', name: 'app' }], worktreeTags: [{ id: 't1', name: 'Todo' }], customTags: [{ id: 'c1', name: 'needs-review' }],
    quickButtons: [{ id: 'b1', label: 'Tests' }], globalQuickButtons: [{ id: 'g1', label: 'Hi' }], sessionTypes: [{ id: 'st1', name: 'Reviewer' }], workflows: []
  })
})

test('describeSteps: project.workflows lists the Run by hand workflows only, for Run workflow', () => {
  const sched = wf({ id: 'w2', name: 'Nightly', nodes: [node('t', 'trigger.schedule', { cron: '0 0 * * *' }), node('end', 'logic.end')] })
  const out = describeSteps(undefined, project({ workflows: [wf(), sched] }))
  assert.deepEqual(out.project.workflows, [{ id: 'w1', name: 'Tidy' }])
  assert.deepEqual(describeSteps(undefined, project()).project.workflows, [])
})

test('describeSteps: kinds gives each one in full, ports and outputs from the registry', () => {
  const { steps } = describeSteps(['logic.if', 'action.shell', 'decide.request'], project())
  assert.deepEqual(steps.map((s) => s.kind), ['logic.if', 'action.shell', 'decide.request'])
  const [ifStep, shell, request] = steps
  assert.deepEqual(ifStep.ports, ['true', 'false'])
  assert.deepEqual(shell.outputs, { exitCode: 'number', stdout: 'text', stderr: 'text' })
  assert.equal(shell.needsWorktree, true)
  assert.equal(shell.sideEffects, true)
  assert.deepEqual(request.ports, ['merge', 'hold', 'timeout'])
  assert.equal(request.waits, true)
  assert.ok(shell.fields.some((f) => f.name === 'command'))
  assert.deepEqual(shell.example, STEP_DOCS['action.shell'].example)
})

test('describeSteps: the write kinds say they need a provider that can write', () => {
  const { steps } = describeSteps(['action.setTicketStatus', 'action.commentOnPr', 'action.shell'], project())
  assert.match(steps[0].note, /provider that can write/)
  assert.match(steps[1].note, /provider that can write/)
  assert.equal(steps[2].note, undefined)
})

test('describeSteps: unknown kinds, or kinds not a list of strings, are BAD_REQUEST naming them', () => {
  assert.throws(() => describeSteps(['logic.if', 'action.nope', 'x'], project()), (e) => e.code === 'BAD_REQUEST' && /action\.nope, x/.test(e.message))
  assert.throws(() => describeSteps('logic.if', project()), (e) => e.code === 'BAD_REQUEST')
  assert.throws(() => describeSteps([], project()), (e) => e.code === 'BAD_REQUEST')
})

test('describeWorkflowFull: the definition as stored, problems in full, times ISO', () => {
  const w = wf({ lastRun: { id: 'r1', status: 'succeeded', startedAt: T } })
  const out = describeWorkflowFull(w, project())
  assert.deepEqual(out, {
    id: 'w1', version: 3, name: 'Tidy', description: '', enabled: true, trigger: 'manual',
    inputs: [], nodes: w.nodes, edges: w.edges, settings: { concurrency: 'queue' }, notes: [], frames: [], problems: [],
    lastRun: { id: 'r1', status: 'succeeded', startedAt: '2026-12-07T09:00:00.000Z' }
  })
})

test('describeWorkflowFull: every problem, with severity, node and field; a missing quick button is one', () => {
  const nodes = [node('t', 'trigger.manual'), ...Array.from({ length: 6 }, (_, i) => node(`s${i}`, 'action.shell', {})), node('qb', 'action.quickButton', { buttonId: 'gone', where: 'new' })]
  const out = describeWorkflowFull(wf({ nodes, edges: [] }), project())
  assert.ok(out.problems.length > 6, 'not capped at 5')
  assert.ok(out.problems.some((p) => p.nodeId === 's0' && p.field === 'command' && p.severity === 'error'))
  assert.ok(out.problems.some((p) => p.nodeId === 'qb' && /quick button/i.test(p.message)))
})


const bare = (id, kind, config = {}) => ({ id, kind, config })
const link = (from, port, to) => ({ from: { node: from, port }, to: { node: to } })

test('prepareDraft: a create is stored off whatever it asks; an update keeps the stored on/off', () => {
  const asked = { name: 'X', enabled: true, nodes: [], edges: [] }
  assert.equal(prepareDraft(asked, undefined).draft.enabled, false)
  assert.equal(prepareDraft(asked, undefined).askedOther, true)
  assert.equal(prepareDraft({ ...asked, enabled: false }, undefined).askedOther, false)
  assert.equal(prepareDraft({ name: 'X', nodes: [], edges: [] }, undefined).askedOther, false, 'absent asks nothing')
  assert.equal(prepareDraft({ ...asked, id: 'w1', enabled: false }, wf({ enabled: true })).draft.enabled, true)
  assert.equal(prepareDraft({ ...asked, id: 'w1', enabled: false }, wf({ enabled: true })).askedOther, true)
})

test('prepareDraft: settings and inputs left out are the defaults on a create, the stored ones on an update', () => {
  assert.deepEqual(prepareDraft({ name: 'X', nodes: [], edges: [] }, undefined).draft.settings, { concurrency: 'queue' })
  assert.deepEqual(prepareDraft({ name: 'X', nodes: [], edges: [] }, undefined).draft.inputs, [])
  const stored = wf({ settings: { concurrency: 'skip' }, inputs: [{ key: 'target', label: 'Target', type: 'string', required: true }] })
  const { draft } = prepareDraft({ id: 'w1', name: 'X', nodes: [], edges: [] }, stored)
  assert.deepEqual(draft.settings, { concurrency: 'skip' })
  assert.deepEqual(draft.inputs, stored.inputs)
  assert.deepEqual(prepareDraft({ name: 'X', nodes: [], edges: [], settings: { concurrency: 'parallel' } }, undefined).draft.settings, { concurrency: 'parallel' })
})

test('prepareDraft: edge ids filled as <from>-<port>, a taken one numbered; given ids kept', () => {
  const { draft } = prepareDraft({
    name: 'X',
    nodes: [bare('t', 'trigger.manual'), bare('a', 'logic.wait', { minutes: 1 }), bare('end', 'logic.end')],
    edges: [{ id: 'a-next', from: { node: 't', port: 'next' }, to: { node: 'a' } }, link('a', 'next', 'end'), link('a', 'next', 't')]
  }, undefined)
  assert.deepEqual(draft.edges.map((e) => e.id), ['a-next', 'a-next-2', 'a-next-3'])
})

const LOOPED = {
  nodes: [bare('end', 'logic.end'), bare('if', 'logic.if', { condition: 'true' }), bare('t', 'trigger.manual'), bare('a', 'action.shell', { command: 'x' }), bare('lost', 'logic.end')],
  // a goes back to the If: a loop
  edges: [link('t', 'next', 'if'), link('if', 'true', 'a'), link('if', 'false', 'end'), link('a', 'next', 'if')]
}
const positions = (draft) => Object.fromEntries(draft.nodes.map((n) => [n.id, n.position]))

test('prepareDraft: missing positions laid out left to right by distance from the trigger, loops and all', () => {
  const pos = positions(prepareDraft({ name: 'X', ...LOOPED }, undefined).draft)
  assert.deepEqual(pos, {
    t: { x: 0, y: 0 }, if: { x: 280, y: 0 },
    // One step past the If, in the order its edges reach them
    a: { x: 560, y: 0 }, end: { x: 560, y: 160 },
    // Unreachable: the column after the last
    lost: { x: 840, y: 0 }
  })
})

test('prepareDraft: given positions are kept; laid-out nodes start a row below the lowest of them', () => {
  const pos = positions(prepareDraft({ name: 'X', ...LOOPED, nodes: [...LOOPED.nodes, { ...bare('kept', 'logic.end'), position: { x: 5, y: 7 } }] }, undefined).draft)
  assert.deepEqual(pos, {
    t: { x: 0, y: 167 }, if: { x: 280, y: 167 }, a: { x: 560, y: 167 }, end: { x: 560, y: 327 }, lost: { x: 840, y: 167 }, kept: { x: 5, y: 7 }
  })
})

test('prepareDraft: not an object, or nodes/edges not lists, are left to workflow.save to refuse', () => {
  assert.throws(() => prepareDraft('x', undefined), (e) => e.code === 'BAD_REQUEST' && /workflow is required/.test(e.message))
  assert.equal(prepareDraft({ name: 'X', nodes: 'no', edges: 7 }, undefined).draft.nodes, 'no')
})

test('get -> save round trip keeps every stored field and drops the read-only ones', () => {
  const w = wf({ description: '', lastRun: { id: 'r1', status: 'succeeded', startedAt: T }, lastTriggerProblem: { at: T, text: 'x' } })
  const { draft, askedOther } = prepareDraft(describeWorkflowFull(w, project()), w)
  assert.equal(askedOther, false)
  for (const k of ['id', 'name', 'description', 'enabled', 'inputs', 'nodes', 'edges', 'settings']) assert.deepEqual(draft[k], w[k], k)
  for (const k of ['version', 'createdAt', 'updatedAt', 'lastRun', 'lastTriggerProblem', 'problems', 'trigger']) assert.equal(k in draft, false, k)
})

test('prepareDraft: non-object nodes pass through; no trigger lays out in column 0 without throwing', () => {
  assert.deepEqual(prepareDraft({ name: 'X', nodes: ['a', 3], edges: [] }, undefined).draft.nodes, ['a', 3])
  const { draft } = prepareDraft({ name: 'X', nodes: [bare('a', 'logic.end'), bare('b', 'logic.end')], edges: [] }, undefined)
  assert.deepEqual(draft.nodes.map((n) => n.position), [{ x: 0, y: 0 }, { x: 0, y: 160 }])
})

test('describeWorkflowFull: lastTriggerProblem.at is ISO', () => {
  const out = describeWorkflowFull(wf({ lastTriggerProblem: { at: T, text: 'boom' } }), project())
  assert.deepEqual(out.lastTriggerProblem, { at: '2026-12-07T09:00:00.000Z', text: 'boom' })
})

test('prepareDraft: a non-boolean enabled is forced and reported; a numeric edge id is kept', () => {
  const r = prepareDraft({ name: 'X', enabled: 'yes', nodes: [], edges: [{ id: 5, from: { node: 'a', port: 'next' }, to: { node: 'b' } }] }, undefined)
  assert.equal(r.draft.enabled, false)
  assert.equal(r.askedOther, true)
  assert.equal(r.draft.edges[0].id, 5)
})

test('describeWorkflowFull returns notes and frames ([] when none); prepareDraft leaves absent ones absent', () => {
  const notes = [{ id: 'n1', position: { x: 0, y: 0 }, size: { w: 200, h: 120 }, text: 'x', color: 'yellow' }]
  const w = wf({ notes })
  const out = describeWorkflowFull(w, project())
  assert.deepEqual([out.notes, out.frames], [notes, []])
  const { draft } = prepareDraft({ name: 'Tidy', nodes: w.nodes, edges: w.edges }, w)
  assert.equal('notes' in draft, false)
  assert.deepEqual(prepareDraft({ name: 'Tidy', nodes: w.nodes, edges: w.edges, notes: [] }, w).draft.notes, [])
})
