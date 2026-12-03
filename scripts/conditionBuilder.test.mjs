// scripts/conditionBuilder.test.mjs — If conditions as builder rows and back (src/renderer/src/conditionBuilder.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { OP_LABELS, conditionText, operatorsFor, parseCondition, pathType, valueKind } from '../src/renderer/src/conditionBuilder.ts'
import { scopeForStep } from '../src/renderer/src/workflowScope.ts'
import { checkExpr, parseExpr } from '../src/shared/workflows/expr.ts'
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

test('parseCondition: exponent numbers and in-list items rows would change stay text', () => {
  assert.equal(parseCondition('inputs.count == 0.0000001'), null)
  assert.equal(parseCondition('inputs.count == 1000000000000000000000'), null)
  assert.ok(parseCondition('inputs.count == -1.5'))
  assert.equal(parseCondition('inputs.env in [" dev", "prod"]'), null)
  assert.equal(parseCondition('inputs.env in ["dev", ""]'), null)
  assert.equal(parseCondition('inputs.env in ["dev ", "prod"]'), null)
  assert.ok(parseCondition('inputs.env in ["dev", "prod"]'))
})

test('parseCondition with a scope: a literal of the wrong type for its property stays text', () => {
  assert.equal(parseCondition('inputs.count == "5"', scope), null)
  assert.equal(parseCondition('inputs.dry == "true"', scope), null)
  assert.equal(parseCondition('inputs.env == 5', scope), null)
  assert.equal(parseCondition('inputs.env == true', scope), null)
  assert.equal(parseCondition('inputs.count == true', scope), null)
  assert.equal(parseCondition('inputs.env in ["dev", 5]', scope), null)
  assert.ok(parseCondition('inputs.count == 5 && inputs.dry == true && inputs.env == "dev"', scope))
  assert.ok(parseCondition('inputs.count != null', scope))
  // Without the scope nothing is checked; a path not in scope has no type, so rows write its value as
  // text: a number there stays text, a text is held
  assert.ok(parseCondition('inputs.count == "5"'))
  assert.equal(parseCondition('nowhere.x == 5', scope), null)
  assert.ok(parseCondition('nowhere.x == "5"', scope))
})

test('round trip: what rows write back has no more problems than what was typed', () => {
  const texts = [
    'inputs.count == 5',
    'inputs.count == "5"',
    'inputs.dry == "true"',
    'inputs.env == 5',
    'inputs.env in ["dev", "prod"]',
    'inputs.env in ["dev", 5]',
    'inputs.count > 2 || inputs.count < -1',
    'inputs.count != null',
    'steps.shell1.exitCode == 0 && inputs.dry == false',
    'inputs.count == 0.0000001',
    'inputs.env in [" dev"]'
  ]
  for (const text of texts) {
    for (const sc of [undefined, scope]) {
      const rows = parseCondition(text, sc)
      if (!rows) continue
      const back = conditionText(rows, scope)
      assert.ok(checkExpr(back, scope, 'boolean').length <= checkExpr(text, scope, 'boolean').length, `${text} -> ${back}`)
    }
  }
})

test('parseCondition with a scope: a half-typed number or yes/no value (written back quoted as it is) stays in rows', () => {
  for (const text of ['inputs.count == ""', 'inputs.count == "1."', 'inputs.count == "abc"', 'inputs.dry == "maybe"', 'inputs.count in [1, "1."]']) {
    const rows = parseCondition(text, scope)
    assert.ok(rows, text)
    assert.equal(conditionText(rows, scope), text)
  }
  assert.deepEqual(parseCondition('inputs.count == "1."', scope), { join: 'all', rows: [{ path: 'inputs.count', op: '==', value: '1.' }] })
  // Rows would write these unquoted, changing what they mean
  assert.equal(parseCondition('inputs.count == "0"', scope), null)
  assert.equal(parseCondition('inputs.count == "12"', scope), null)
  assert.equal(parseCondition('inputs.count == " 5"', scope), null)
  assert.equal(parseCondition('inputs.dry == "true"', scope), null)
  assert.equal(parseCondition('inputs.dry == "false"', scope), null)
  assert.equal(parseCondition('inputs.count in [1, "2"]', scope), null)
  // `in` takes a list; one value would be written back as a list
  assert.equal(parseCondition('inputs.count in "1."', scope), null)
  assert.equal(parseCondition('inputs.name in "a"', scope), null)
  assert.equal(parseCondition('inputs.dry in "x"'), null)
})

test('parseCondition on a list: contains checks the item type, in is not a row', () => {
  const ls = { kind: 'object', fields: { ln: { kind: 'list', of: { kind: 'number' } }, lb: { kind: 'list', of: { kind: 'boolean' } }, ls: { kind: 'list', of: { kind: 'string' } } } }
  assert.equal(parseCondition('ln contains "0"', ls), null)
  assert.equal(parseCondition('lb contains "true"', ls), null)
  assert.ok(parseCondition('ln contains 0', ls))
  assert.ok(parseCondition('ln contains "1."', ls))
  assert.ok(parseCondition('ls contains "0"', ls))
  assert.equal(parseCondition('ln in [1, 2]', ls), null)
  assert.equal(parseCondition('ls in ["a"]', ls), null)
})

test('parseCondition with a scope: whatever it gives back writes the same condition (a sweep)', () => {
  const sc = {
    kind: 'object',
    fields: {
      n: { kind: 'number' },
      nn: { kind: 'number', nullable: true },
      b: { kind: 'boolean' },
      s: { kind: 'string' },
      e: { kind: 'enum', values: ['a', 'b'] },
      ln: { kind: 'list', of: { kind: 'number' } },
      lb: { kind: 'list', of: { kind: 'boolean' } },
      o: { kind: 'object', nullable: true, fields: { x: { kind: 'number' } } }
    }
  }
  const vals = ['', '1.', 'abc', '0', '-0', ' 5', '5 ', 'true', 'false', 'True', '1.0', '01', 'a"b', 'a\\b', '1e3', '-', '.5', '1,2']
  const strip = (e) => JSON.stringify(e, (k, v) => (k === 'at' ? undefined : v))
  let held = 0
  for (const p of ['n', 'nn', 'b', 's', 'e', 'ln', 'lb', 'o.x', 'nowhere']) {
    for (const op of ['==', '!=', '<', 'contains', 'in']) {
      for (const v of vals) {
        const lit = JSON.stringify(v)
        for (const text of [`${p} ${op} ${lit}`, `${p} ${op} 5`, `${p} ${op} true`, `${p} in [${lit}]`, `${p} in [1, ${lit}]`, `${p} == 0 && (${p} ${op} ${lit} && ${p} != null)`]) {
          const rows = parseCondition(text, sc)
          if (!rows) continue
          held++
          assert.equal(strip(parseExpr(conditionText(rows, sc))), strip(parseExpr(text.replace(/[()]/g, ''))), text)
        }
      }
    }
  }
  assert.ok(held > 100)
})
