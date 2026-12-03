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
import { parseExpr } from '../src/shared/workflows/expr.ts'

test('parseExpr: precedence and shapes', () => {
  assert.deepEqual(parseExpr('a.b == "x" && !c || d'), {
    t: 'or',
    l: { t: 'and', l: { t: 'cmp', op: '==', l: { t: 'path', path: ['a', 'b'], at: 0 }, r: { t: 'lit', value: 'x', at: 7 }, at: 4 }, r: { t: 'not', e: { t: 'path', path: ['c'], at: 15 }, at: 14 } },
    r: { t: 'path', path: ['d'], at: 20 }
  })
  assert.deepEqual(parseExpr("x in ['a', 'b']").r, { t: 'list', items: [{ t: 'lit', value: 'a', at: 6 }, { t: 'lit', value: 'b', at: 11 }], at: 5 })
  assert.deepEqual(parseExpr('(n >= 2.5)'), { t: 'cmp', op: '>=', l: { t: 'path', path: ['n'], at: 1 }, r: { t: 'lit', value: 2.5, at: 6 }, at: 3 })
  assert.equal(parseExpr('s contains "it\\"s"').r.value, 'it"s')
})

test('parseExpr: errors carry the position', () => {
  for (const [text, message, at] of [
    ['a ==', 'expected a value', 4],
    ['a = b', 'unexpected "="', 2],
    ['"open', 'unclosed text', 0],
    ['a b', 'unexpected "b"', 2],
    ['', 'expected a value', 0],
    ['a.', 'expected a property name after "."', 2]
  ]) {
    assert.throws(() => parseExpr(text), (err) => err.message === message && err.at === at, text)
  }
})
