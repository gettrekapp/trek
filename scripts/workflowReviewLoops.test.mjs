// scripts/workflowReviewLoops.test.mjs — Workflows W8: Create worktree's source, steps' passes, the findings note, the capability
import test from 'node:test'
import assert from 'node:assert/strict'
import { CAPABILITY } from '../src/shared/protocolV2.ts'
import { STATIC_CAPABILITIES } from '../server/src/capabilities.ts'
import { FEATURE_NAMES } from '../src/renderer/src/backendFeatures.ts'

test('W8: the workflowReviewLoops capability is offered and is a client feature', () => {
  assert.equal(CAPABILITY.workflowReviewLoops, 'workflowReviewLoops')
  assert.ok(STATIC_CAPABILITIES.includes('workflowReviewLoops'))
  assert.ok(FEATURE_NAMES.includes('workflowReviewLoops'))
})

import { NODE_DEFS } from '../src/shared/workflows/registry.ts'

const check = (config) => NODE_DEFS['action.createWorktree'].check(config).map((p) => `${p.field}: ${p.message}`)

test('W8: Create worktree checks its source', () => {
  assert.deepEqual(check({ repositoryId: 'r1', branch: 'fix/x' }), [], 'no source is branch')
  assert.deepEqual(check({ repositoryId: 'r1', source: 'branch', branch: 'fix/x' }), [])
  assert.deepEqual(check({ repositoryId: 'r1', source: 'branch' }), ['branch: Branch is empty'])
  assert.deepEqual(check({ repositoryId: 'r1', source: 'pr', pr: '{{ pr.url }}' }), [], 'a pr source needs no branch')
  assert.deepEqual(check({ repositoryId: 'r1', source: 'pr' }), ['pr: Pull request is empty'])
  assert.deepEqual(check({ repositoryId: 'r1', source: 'tag', branch: 'x' }), ['source: Source must be one of branch, pr'])
})

test('W8: Create worktree outputs and the templates it renders', () => {
  const def = NODE_DEFS['action.createWorktree']
  assert.deepEqual(Object.keys(def.outputs({})), ['worktreeId', 'branch', 'created', 'pr', 'server'])
  assert.deepEqual(def.expressions({ source: 'pr', pr: '{{ inputs.pr }}', branch: 'ignored' }), [{ field: 'pr', kind: 'template', text: '{{ inputs.pr }}' }])
  assert.deepEqual(def.expressions({ branch: 'fix/{{ ticket.id }}' }), [{ field: 'branch', kind: 'template', text: 'fix/{{ ticket.id }}' }])
})

import { nodeSummary } from '../src/renderer/src/workflows.ts'

test('W8: the Create worktree card says what it checks out', () => {
  const n = (config) => ({ id: 'mk', kind: 'action.createWorktree', position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(n({ repositoryId: 'r1', branch: 'fix/{{ ticket.id }}' })), 'fix/{{ ticket.id }}')
  assert.equal(nodeSummary(n({ repositoryId: 'r1', source: 'pr', pr: '{{ inputs.pr }}' })), 'PR {{ inputs.pr }}')
  assert.equal(nodeSummary(n({ repositoryId: 'r1', source: 'pr' })), 'No pull request yet')
})

import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { stepRows } from '../src/renderer/src/workflowRuns.ts'

test('W8: an If may read steps.<id>.passes; it is a number', () => {
  const at = { x: 0, y: 0 }
  const n = (id, kind, config = {}) => ({ id, kind, position: at, config })
  const e = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
  const g = (condition) => ({
    inputs: [],
    nodes: [n('t', 'trigger.manual'), n('review', 'action.startAgent', { prompt: 'Review', wait: true }), n('cap', 'logic.if', { condition }), n('ask', 'decide.request', { question: 'Again?', options: [{ key: 'again', label: 'Again' }, { key: 'stop', label: 'Stop' }] }), n('end', 'logic.end')],
    edges: [e('t', 'next', 'review'), e('review', 'next', 'cap'), e('cap', 'true', 'end'), e('cap', 'false', 'ask'), e('ask', 'again', 'review'), e('ask', 'stop', 'end')]
  })
  assert.deepEqual(validateWorkflow(g('steps.review.passes >= 3')).filter((p) => p.severity === 'error'), [])
  assert.ok(validateWorkflow(g('steps.review.passes == "3"')).some((p) => p.severity === 'error'), 'passes is a number')
})

test('W8: the run view numbers a step that ran more than once', () => {
  const rows = stepRows({ steps: [
    { nodeId: 'review', kind: 'action.startAgent', status: 'succeeded', startedAt: 1 },
    { nodeId: 'fix', kind: 'action.shell', status: 'succeeded', startedAt: 2 },
    { nodeId: 'review', kind: 'action.startAgent', status: 'running', startedAt: 3 }
  ] })
  assert.deepEqual(rows.map((r) => r.label), ['Start agent · pass 1', 'Run command', 'Start agent · pass 2'])
})

import { findingsReaders } from '../src/shared/workflows/reads.ts'
import { findingsNote } from '../src/shared/workflows/findings.ts'

test('W8: which steps\' findings the workflow uses', () => {
  const n = (id, kind, config = {}) => ({ id, kind, config })
  const nodes = [
    n('a', 'action.startAgent', { prompt: 'x' }), n('b', 'action.startAgents', {}), n('c', 'action.startAgent', { prompt: 'x' }),
    n('d', 'action.startAgent', { prompt: 'x' }), n('e', 'action.startAgent', { prompt: 'x' }),
    n('fix', 'action.workFindings', { from: ['a'], prompt: 'Fix {{ finding.title }}' }),
    n('if', 'logic.if', { condition: 'steps.b.findings.total > 0 && steps.c.status == "done"' }),
    n('ask', 'decide.ask', { mode: 'yesno', question: 'Ship?', state: ['steps.d.findings'] }),
    n('note', 'action.setNote', { note: '{{ steps.e.sessionId }}', mode: 'append' })
  ]
  assert.deepEqual([...findingsReaders(nodes)].sort(), ['a', 'b', 'd'])
})

test('W8: the findings note names the workflow and report_finding', () => {
  const note = findingsNote('Review and fix')
  assert.ok(note.includes('"Review and fix"') && note.includes('report_finding') && note.includes('$TREK_TERMINAL_ID'))
})
