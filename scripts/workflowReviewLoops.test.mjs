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
  assert.deepEqual(Object.keys(def.outputs({})), ['worktreeId', 'branch', 'created', 'pr'])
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
