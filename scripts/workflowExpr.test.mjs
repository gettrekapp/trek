// scripts/workflowExpr.test.mjs — workflows' property types (properties.ts) and expression language (expr.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { T, baseScope, fieldOf, typeLabel } from '../src/shared/workflows/properties.ts'

test('baseScope: worktree is nullable unless required; inputs are typed', () => {
  const s = baseScope({ worktreeRequired: false, inputs: [{ key: 'env', label: 'Env', type: 'enum', options: ['dev', 'prod'], required: true }, { key: 'n', label: 'N', type: 'number', required: false }], steps: {} })
  assert.equal(fieldOf(s, 'worktree').nullable, true)
  assert.equal(fieldOf(s, 'ticket').nullable, true)
  assert.deepEqual(fieldOf(fieldOf(s, 'inputs'), 'env'), { kind: 'enum', values: ['dev', 'prod'] })
  assert.deepEqual(fieldOf(fieldOf(s, 'inputs'), 'n'), { kind: 'number', nullable: true })
  assert.equal(fieldOf(baseScope({ worktreeRequired: true, inputs: [], steps: {} }), 'worktree').nullable, undefined)
})

test('typeLabel', () => {
  assert.equal(typeLabel(T.enumOf(['a', 'b'])), 'one of a, b')
  assert.equal(typeLabel(T.nullable(T.string)), 'text or empty')
  assert.equal(typeLabel(T.list(T.string)), 'list of text')
})
