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
