// scripts/serverMcpWorkflowAuthoring.test.mjs — server/src/mcp/workflowAuthoring.ts: the catalog, the full description, the save draft
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeSteps, describeWorkflowFull } from '../server/src/mcp/workflowAuthoring.ts'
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

test('describeSteps: no kinds is the index of all 27, the rules and the project\'s ids', () => {
  const out = describeSteps(undefined, project())
  assert.equal(out.steps.length, Object.keys(NODE_DEFS).length)
  assert.deepEqual(out.steps[0], { kind: 'trigger.manual', group: 'trigger', label: 'Run by hand', summary: out.steps[0].summary })
  assert.equal(typeof out.rules.graph, 'string')
  assert.deepEqual(out.project, {
    repositories: [{ id: 'repo1', name: 'app' }], worktreeTags: [{ id: 't1', name: 'Todo' }], customTags: [{ id: 'c1', name: 'needs-review' }],
    quickButtons: [{ id: 'b1', label: 'Tests' }], globalQuickButtons: [{ id: 'g1', label: 'Hi' }], sessionTypes: [{ id: 'st1', name: 'Reviewer' }]
  })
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
    inputs: [], nodes: w.nodes, edges: w.edges, settings: { concurrency: 'queue' }, problems: [],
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
