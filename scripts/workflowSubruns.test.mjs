// scripts/workflowSubruns.test.mjs — Run workflow step: registry, input coercion, step docs, words
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf } from '../src/shared/workflows/registry.ts'
import { STEP_DOCS } from '../src/shared/workflows/stepDocs.ts'
import { childInputs, runWorkflowTargetOf } from '../src/shared/workflows/subruns.ts'
import { startedByText } from '../src/shared/workflows/runs.ts'
import { RUN_BY, MAX_RUN_CHAIN } from '../src/shared/model/workflows.ts'

const def = NODE_DEFS['action.runWorkflow']

test('Run workflow: one port, its outputs, waits only with wait, needs no worktree itself', () => {
  assert.equal(def.label, 'Run workflow')
  assert.equal(def.group, 'action')
  assert.deepEqual(portsOf({ id: 'run1', kind: 'action.runWorkflow', config: {} }), ['next'])
  assert.deepEqual(Object.keys(def.outputs({})), ['runId', 'status', 'error'])
  assert.deepEqual(def.outputs({}).status, { kind: 'enum', values: ['started', 'queued', 'succeeded', 'failed', 'cancelled', 'timedOut'] })
  assert.equal(def.waits({ wait: true }), true)
  assert.equal(def.waits({}), false)
  assert.equal(def.needsWorktree, false)
  assert.equal(def.sideEffects, true)
})

test('Run workflow: its own checks', () => {
  assert.deepEqual(def.check({}).map((p) => [p.field, p.message]), [['workflowId', 'Choose a workflow']])
  assert.deepEqual(def.check({ workflowId: 'w2', inputs: { a: 'x', b: 3, c: true } }), [])
  assert.deepEqual(def.check({ workflowId: 'w2', inputs: { a: { x: 1 } } }).map((p) => p.field), ['inputs'])
  assert.deepEqual(def.check({ workflowId: 'w2', inputs: [] }).map((p) => p.field), ['inputs'])
  assert.deepEqual(def.check({ workflowId: 'w2', timeoutMinutes: 0 }).map((p) => p.field), ['timeoutMinutes'])
})

test('Run workflow: text inputs are templates', () => {
  assert.deepEqual(def.expressions({ inputs: { a: 'Fix {{ ticket.title }}', b: 3, c: true } }), [{ field: 'inputs.a', kind: 'template', text: 'Fix {{ ticket.title }}' }])
  assert.deepEqual(def.expressions({}), [])
})

test('childInputs renders text and coerces by the input type', () => {
  const defs = [
    { key: 'title', label: 'Title', type: 'string', required: true },
    { key: 'count', label: 'Count', type: 'number', required: false },
    { key: 'deep', label: 'Deep', type: 'boolean', required: false },
    { key: 'mode', label: 'Mode', type: 'enum', options: ['review', 'dev'], required: false },
    { key: 'empty', label: 'Empty', type: 'string', required: false }
  ]
  const render = (t) => t.replace('{{ x }}', 'X')
  assert.deepEqual(childInputs(defs, { title: 'Fix {{ x }}', count: ' 3 ', deep: 'TRUE', mode: ' dev ', empty: '  ', extra: 'ignored' }, render), { title: 'Fix X', count: 3, deep: true, mode: 'dev' })
  assert.deepEqual(childInputs(defs, { count: 4, deep: false }, render), { count: 4, deep: false })
  assert.deepEqual(childInputs(defs, undefined, render), {})
  assert.throws(() => childInputs(defs, { count: 'many' }, render), /Count: "many" isn't a number/)
  assert.throws(() => childInputs(defs, { deep: 'maybe' }, render), /Deep: "maybe" isn't true or false/)
})

test('runWorkflowTargetOf: trigger kind, whether it needs a worktree, inputs', () => {
  const w = { id: 'w2', name: 'Review', inputs: [{ key: 'a', label: 'A', type: 'string', required: true }], nodes: [{ id: 't', kind: 'trigger.manual', config: { allowNoWorktree: true } }] }
  assert.deepEqual(runWorkflowTargetOf(w), { id: 'w2', name: 'Review', trigger: 'trigger.manual', needsWorktree: false, inputs: w.inputs })
  assert.equal(runWorkflowTargetOf({ ...w, nodes: [{ id: 't', kind: 'trigger.manual', config: {} }] }).needsWorktree, true)
  assert.equal(runWorkflowTargetOf({ ...w, nodes: [] }).trigger, null)
})

test('a run another workflow started: by workflow, named in its words; the chain limit', () => {
  assert.ok(RUN_BY.includes('workflow'))
  assert.equal(MAX_RUN_CHAIN, 10)
  assert.equal(startedByText({ by: 'workflow' }), 'Started by another workflow')
  assert.equal(startedByText({ trigger: { by: 'workflow', test: false }, startedByRun: { runId: 'r1', nodeId: 'run1', workflowId: 'w1', workflowName: 'Triage' } }), 'Started by Triage (workflow)')
})

test('Run workflow is documented and its example validates its own check', () => {
  const doc = STEP_DOCS['action.runWorkflow']
  assert.deepEqual(doc.fields.map((f) => f.name), ['workflowId', 'inputs', 'wait', 'timeoutMinutes'])
  assert.deepEqual(def.check(doc.example), [])
})

test('childInputs: literals respect the input type', () => {
  const defs = [
    { key: 's', label: 'S', type: 'string', required: false },
    { key: 'n', label: 'N', type: 'number', required: false },
    { key: 'b', label: 'B', type: 'boolean', required: false },
    { key: 'e', label: 'E', type: 'enum', options: ['x'], required: false }
  ]
  const id = (t) => t
  assert.deepEqual(childInputs(defs, { s: 5, n: 2, b: true }, id), { s: '5', n: 2, b: true })
  assert.throws(() => childInputs(defs, { s: true }, id), /S: true isn't text/)
  assert.throws(() => childInputs(defs, { n: true }, id), /N: true isn't a number/)
  assert.throws(() => childInputs(defs, { e: true }, id), /E: true isn't one of the options/)
  assert.throws(() => childInputs(defs, { b: 1 }, id), /B: 1 isn't true or false/)
  assert.throws(() => childInputs(defs, { e: 1 }, id), /E: 1 isn't one of the options/)
})
