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
import { checkExpr, evalExpr } from '../src/shared/workflows/expr.ts'

const scope = T.object({
  pr: T.nullable(T.object({ state: T.enumOf(['open', 'closed', 'merged']), url: T.string })),
  steps: T.object({ sh: T.object({ exitCode: T.number, stdout: T.string }) }),
  worktree: T.object({ customTags: T.list(T.string), note: T.nullable(T.string) }),
  inputs: T.object({ go: T.boolean })
})

test('checkExpr: well-typed conditions have no problems', () => {
  for (const text of [
    'pr.state == "merged"',
    'pr == null',
    'steps.sh.exitCode != 0 && steps.sh.stdout contains "FAIL"',
    'worktree.customTags contains "urgent"',
    'pr.state in ["open", "merged"]',
    '!inputs.go || worktree.note == null'
  ]) assert.deepEqual(checkExpr(text, scope, 'boolean'), [], text)
})

test('checkExpr: type errors name the problem', () => {
  const one = (text) => checkExpr(text, scope, 'boolean').map((p) => p.message)
  assert.deepEqual(one('pr.state == "done"'), ['"done" is not one of pr.state\'s values: open, closed, merged'])
  assert.deepEqual(one('pr.title == "x"'), ['unknown property pr.title'])
  assert.deepEqual(one('steps.sh.exitCode > "1"'), ['> needs two numbers or two dates, not number and text'])
  assert.deepEqual(one('steps.sh.exitCode == null'), ['steps.sh.exitCode is never empty'])
  assert.deepEqual(one('steps.sh.stdout'), ['the condition must be yes/no, not text'])
  assert.deepEqual(one('inputs.go && steps.sh.exitCode'), ['&& needs yes/no on both sides, not number'])
  assert.deepEqual(one('pr.state =='), ['expected a value'])
})

test('evalExpr: null-safe', () => {
  const values = { pr: null, steps: { sh: { exitCode: 1, stdout: 'x FAIL' } }, worktree: { customTags: ['urgent'], note: null }, inputs: { go: false } }
  const run = (text) => evalExpr(text, values)
  assert.equal(run('pr.state == "merged"'), false)
  assert.equal(run('pr == null'), true)
  assert.equal(run('steps.sh.exitCode != 0 && steps.sh.stdout contains "FAIL"'), true)
  assert.equal(run('worktree.customTags contains "urgent"'), true)
  assert.equal(run('pr.state in ["open"]'), false)
  assert.equal(run('!inputs.go'), true)
})

// ---- review follow-ups ----
import { typeAt, valueAt } from '../src/shared/workflows/properties.ts'
import { ExprError } from '../src/shared/workflows/expr.ts'

const scope2 = T.object({
  l: T.list(T.string),
  s: T.string,
  o: T.object({ a: T.string }),
  d1: T.datetime,
  d2: T.datetime,
  n: T.number,
  pr: T.nullable(T.object({ state: T.enumOf(['open', 'closed', 'merged']) })),
  steps: T.object({ sh: T.object({ exitCode: T.number }) })
})
const msgs = (text, s = scope2) => checkExpr(text, s, 'boolean').map((p) => p.message)

test('deep or long input is a problem, not a stack overflow', () => {
  for (const text of ['('.repeat(2000) + 'a' + ')'.repeat(2000), '!'.repeat(3000) + 'a', '['.repeat(2000), Array(3000).fill('a').join('&&'), Array(3000).fill('a').join('||')]) {
    const problems = checkExpr(text, scope2, 'boolean')
    assert.equal(problems.length, 1)
    assert.match(problems[0].message, /^the condition is too (deeply nested|long)$/)
  }
  assert.equal(checkExpr('('.repeat(2000) + 'a' + ')'.repeat(2000), scope2)[0].message, 'the condition is too deeply nested')
  assert.equal(checkExpr(Array(3000).fill('a').join('&&'), scope2)[0].message, 'the condition is too long')
  assert.deepEqual(checkExpr('((((n > 1))))', scope2, 'boolean'), [])
})

test('== and != refuse lists and objects', () => {
  assert.deepEqual(msgs('l == l'), ['== compares text, numbers, yes/no or dates, not list of text'])
  assert.deepEqual(msgs('o != o'), ['!= compares text, numbers, yes/no or dates, not object'])
})

test('datetimes compare as numbers at runtime', () => {
  assert.deepEqual(msgs('d1 < d2'), [])
  assert.equal(evalExpr('d1 < d2', { d1: 1000, d2: 2000 }), true)
  assert.equal(evalExpr('d1 < d2', { d1: 3000, d2: 2000 }), false)
})

test('negative number literals', () => {
  assert.deepEqual(parseExpr('steps.sh.exitCode != -1').r, { t: 'lit', value: -1, at: 21 })
  assert.deepEqual(msgs('steps.sh.exitCode != -1'), [])
  assert.deepEqual(msgs('n > -1.5'), [])
  assert.equal(evalExpr('n > -1', { n: 0 }), true)
  assert.throws(() => parseExpr('n - 1'), (e) => e.message === 'unexpected "-"')
})

test('escapes: only backslash and quotes', () => {
  assert.equal(parseExpr("s == 'it\\'s'").r.value, "it's")
  assert.equal(parseExpr('s == "a\\\\b"').r.value, 'a\\b')
  assert.throws(() => parseExpr('s == "a\\nb"'), (e) => e instanceof ExprError && e.message === 'unknown escape \\n' && e.at === 7)
})

test('typeAt and valueAt', () => {
  assert.deepEqual(typeAt(scope2, ['o', 'a']).type, T.string)
  assert.equal(typeAt(scope2, ['o', 'zz', 'q']).missingAt, 1)
  assert.equal(typeAt(scope2, ['pr', 'state']).viaNullable, true)
  assert.equal(valueAt({ a: { b: 1 } }, ['a', 'b']), 1)
  assert.equal(valueAt({ a: null }, ['a', 'b']), null)
  assert.equal(valueAt({ l: ['x'] }, ['l', 'length']), null)
  assert.equal(valueAt({}, ['toString']), null)
  assert.deepEqual(valueAt({ l: ['x'] }, ['l']), ['x'])
})

test('null compares unequal to every non-null value', () => {
  assert.equal(evalExpr('x != 0', { x: null }), true)
  assert.equal(evalExpr('x == 0', { x: null }), false)
  assert.equal(evalExpr('x < 1', { x: null }), false)
})

test('remaining checker and evaluator cases', () => {
  assert.deepEqual(msgs('l contains 1'), ['contains needs text in text, or an item in a list, not number in list of text'])
  assert.deepEqual(msgs('s in l'), ['"in" needs a list: [..]'])
  assert.deepEqual(msgs('pr.state in ["open", "done"]'), ['"done" is not one of pr.state\'s values: open, closed, merged'])
  assert.equal(evalExpr('x in ["a", "b"]', { x: 'b' }), true)
  assert.equal(evalExpr("x == 'a'", { x: 'a' }), true)
  assert.deepEqual(checkExpr('pr.state == "done"', scope2, 'boolean').map((p) => p.at), [12])
})
