// scripts/workflowTemplate.test.mjs — {{ path }} templates in workflow node fields (template.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkTemplate, renderTemplate, templatePaths } from '../src/shared/workflows/template.ts'
import { T } from '../src/shared/workflows/properties.ts'

const scope = T.object({ ticket: T.nullable(T.object({ id: T.string })), worktree: T.object({ branch: T.string, customTags: T.list(T.string) }) })

test('templatePaths', () => {
  assert.deepEqual(templatePaths('Fix {{ ticket.id }} on {{worktree.branch}}'), [['ticket', 'id'], ['worktree', 'branch']])
})

test('checkTemplate', () => {
  assert.deepEqual(checkTemplate('Fix {{ ticket.id }} ({{ worktree.customTags }})', scope), [])
  assert.deepEqual(checkTemplate('{{ ticket.title }}', scope).map((p) => p.message), ['unknown property ticket.title'])
  assert.deepEqual(checkTemplate('{{ worktree }}', scope).map((p) => p.message), ["{{ worktree }} is an object: name one of its fields"])
  assert.deepEqual(checkTemplate('Fix {{ ticket.id', scope).map((p) => p.message), ['"{{" is not closed'])
  assert.deepEqual(checkTemplate('{{ a b }}', scope).map((p) => p.message), ['{{ a b }} must be a property path like ticket.id'])
})

test('renderTemplate: lists joined, empty values refused', () => {
  const values = { ticket: { id: 'TOW-1' }, worktree: { branch: 'b', customTags: ['x', 'y'] } }
  assert.equal(renderTemplate('Fix {{ ticket.id }} ({{ worktree.customTags }})', values), 'Fix TOW-1 (x, y)')
  assert.throws(() => renderTemplate('{{ ticket.id }}', { ticket: null }), /\{\{ ticket.id \}\} is empty in this run/)
})

import { shellQuote } from '../src/shared/workflows/template.ts'

test('renderTemplate: numbers, booleans, non-paths, lists of objects, list fields', () => {
  assert.equal(renderTemplate('{{ n }} {{ b }}', { n: 3, b: false }), '3 false')
  assert.throws(() => renderTemplate('{{ l.length }}', { l: ['a'] }), /\{\{ l.length \}\} is empty in this run/)
  assert.throws(() => renderTemplate('{{ a b }}', {}), /\{\{ a b \}\} must be a property path like ticket.id/)
  assert.throws(() => renderTemplate('{{ x }}', { x: [{ a: 1 }] }), /\{\{ x \}\} is a list of objects/)
})

test('shellQuote and the quote option', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
  assert.equal(renderTemplate('echo {{ x }} {{ y }}', { x: "a b'c", y: 1 }, { quote: shellQuote }), `echo 'a b'\\''c' '1'`)
  assert.equal(renderTemplate('echo {{ x }}', { x: 'q' }), 'echo q')
})
