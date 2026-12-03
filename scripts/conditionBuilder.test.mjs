// scripts/conditionBuilder.test.mjs — If conditions as builder rows and back (src/renderer/src/conditionBuilder.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { OP_LABELS, conditionText, operatorsFor, parseCondition, pathType, valueKind } from '../src/renderer/src/conditionBuilder.ts'
import { scopeForStep } from '../src/renderer/src/workflowScope.ts'
import { checkExpr } from '../src/shared/workflows/expr.ts'
import { T } from '../src/shared/workflows/properties.ts'

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const draft = {
  inputs: [
    { key: 'env', label: 'Env', type: 'enum', options: ['dev', 'prod'], required: true },
    { key: 'count', label: 'Count', type: 'number', required: false },
    { key: 'dry', label: 'Dry run', type: 'boolean', required: true }
  ],
  nodes: [node('trigger', 'trigger.manual'), node('shell1', 'action.shell', { command: 'ls' }), node('if1', 'logic.if', { condition: '' }), node('end', 'logic.end')],
  edges: [edge('trigger', 'next', 'shell1'), edge('shell1', 'next', 'if1'), edge('if1', 'true', 'end'), edge('if1', 'false', 'end')]
}
const scope = scopeForStep(draft, 'if1')

test('parseCondition: empty is an empty "all"; && and || chains become rows', () => {
  assert.deepEqual(parseCondition(''), { join: 'all', rows: [] })
  assert.deepEqual(parseCondition('steps.shell1.exitCode == 0 && inputs.env == "prod"'), {
    join: 'all',
    rows: [
      { path: 'steps.shell1.exitCode', op: '==', value: '0' },
      { path: 'inputs.env', op: '==', value: 'prod' }
    ]
  })
  assert.deepEqual(parseCondition('inputs.dry == true || inputs.count >= 3').join, 'any')
  assert.deepEqual(parseCondition('(inputs.dry == true) && (inputs.count < 2)').rows.length, 2)
})

test('parseCondition: empty checks, lists; null for what rows cannot hold', () => {
  assert.deepEqual(parseCondition('ticket.id == null').rows, [{ path: 'ticket.id', op: 'empty', value: '' }])
  assert.deepEqual(parseCondition('ticket.id != null').rows, [{ path: 'ticket.id', op: 'notEmpty', value: '' }])
  assert.deepEqual(parseCondition('inputs.env in ["dev", "prod"]').rows, [{ path: 'inputs.env', op: 'in', value: 'dev, prod' }])
  for (const text of ['a == 1 && b == 2 || c == 3', '!inputs.dry', 'inputs.dry', 'inputs.env == inputs.env', '"x" == inputs.env', 'inputs.count < null', 'inputs.env in ["a,b"]', 'garbage ((']) {
    assert.equal(parseCondition(text), null, text)
  }
})

test('conditionText: values written by the property\'s type; rows without a property are skipped', () => {
  const text = conditionText(
    {
      join: 'all',
      rows: [
        { path: 'steps.shell1.exitCode', op: '==', value: '0' },
        { path: 'inputs.env', op: 'in', value: 'dev, prod' },
        { path: 'inputs.dry', op: '!=', value: 'true' },
        { path: 'ticket.id', op: 'notEmpty', value: '' },
        { path: 'steps.shell1.stdout', op: 'contains', value: 'say "hi"' },
        { path: '', op: '==', value: 'x' }
      ]
    },
    scope
  )
  assert.equal(text, 'steps.shell1.exitCode == 0 && inputs.env in ["dev", "prod"] && inputs.dry != true && ticket.id != null && steps.shell1.stdout contains "say \\"hi\\""')
  assert.deepEqual(checkExpr(text, scope, 'boolean'), [])
  assert.equal(conditionText({ join: 'any', rows: [{ path: 'inputs.count', op: '>', value: 'abc' }, { path: 'ticket.id', op: 'empty', value: '' }] }, scope), 'inputs.count > "abc" || ticket.id == null')
})

test('round trip: text → rows → text', () => {
  for (const text of ['steps.shell1.exitCode == 0 && inputs.env == "prod"', 'inputs.dry == true || inputs.count >= 3', 'ticket.id == null', 'inputs.env in ["dev", "prod"]', 'worktree.customTags contains "urgent"']) {
    assert.equal(conditionText(parseCondition(text), scope), text)
  }
})

test('pathType: through a nullable object, the leaf may be empty; unknown is undefined', () => {
  assert.deepEqual(pathType(scope, 'ticket.id'), { kind: 'string', nullable: true })
  assert.deepEqual(pathType(scope, 'worktree.branch'), { kind: 'string' })
  assert.equal(pathType(scope, 'nope.x'), undefined)
  assert.equal(pathType(scope, ''), undefined)
})

test('operatorsFor: what the checker accepts per type; empty checks for nullable', () => {
  assert.deepEqual(operatorsFor(T.number), ['==', '!=', '<', '>', '<=', '>='])
  assert.deepEqual(operatorsFor(T.nullable(T.number)), ['==', '!=', '<', '>', '<=', '>=', 'empty', 'notEmpty'])
  assert.deepEqual(operatorsFor(T.enumOf(['a'])), ['==', '!=', 'in'])
  assert.deepEqual(operatorsFor(T.string), ['==', '!=', 'contains', 'in'])
  assert.deepEqual(operatorsFor(T.boolean), ['==', '!='])
  assert.deepEqual(operatorsFor(T.list(T.string)), ['contains'])
  assert.deepEqual(operatorsFor(T.datetime), [])
  assert.deepEqual(operatorsFor(undefined), ['==', '!='])
  for (const op of ['==', '!=', '<', '>', '<=', '>=', 'contains', 'in', 'empty', 'notEmpty']) assert.ok(OP_LABELS[op], op)
})

test('valueKind: what the value control is', () => {
  assert.deepEqual(valueKind(T.enumOf(['a', 'b']), '=='), { kind: 'enum', values: ['a', 'b'] })
  assert.deepEqual(valueKind(T.enumOf(['a', 'b']), 'in'), { kind: 'text' })
  assert.deepEqual(valueKind(T.number, '<'), { kind: 'number' })
  assert.deepEqual(valueKind(T.boolean, '=='), { kind: 'boolean' })
  assert.deepEqual(valueKind(T.list(T.enumOf(['x'])), 'contains'), { kind: 'enum', values: ['x'] })
  assert.deepEqual(valueKind(T.nullable(T.string), 'empty'), { kind: 'none' })
  assert.deepEqual(valueKind(undefined, '=='), { kind: 'text' })
})
