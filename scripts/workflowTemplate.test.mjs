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

test('renderTemplate: numbers, booleans, non-paths, lists of objects, list fields', () => {
  assert.equal(renderTemplate('{{ n }} {{ b }}', { n: 3, b: false }), '3 false')
  assert.throws(() => renderTemplate('{{ l.length }}', { l: ['a'] }), /\{\{ l.length \}\} is empty in this run/)
  assert.throws(() => renderTemplate('{{ a b }}', {}), /\{\{ a b \}\} must be a property path like ticket.id/)
  assert.throws(() => renderTemplate('{{ x }}', { x: [{ a: 1 }] }), /\{\{ x \}\} is a list of objects/)
})

import { execFileSync } from 'node:child_process'
import { checkShellTemplate, renderShellCommand } from '../src/shared/workflows/template.ts'

// Real /bin/sh, fixed harmless commands only: the values are what is hostile.
const sh = (text, values) => {
  const { command, env } = renderShellCommand(text, values)
  return execFileSync('/bin/sh', ['-c', command], { env: { ...process.env, ...env }, encoding: 'utf8' })
}

test('renderShellCommand: a bare hole is one safe argument', () => {
  for (const msg of ['$(echo INJECTED)', '; echo INJECTED', '`echo INJECTED`', 'a b  c']) {
    assert.equal(sh('printf %s {{ x }}', { x: msg }), msg)
  }
  assert.deepEqual(renderShellCommand('echo {{ x }}', { x: 'q' }), { command: 'echo "${TREK_WF_1}"', env: { TREK_WF_1: 'q' } })
})

test('renderShellCommand: a hole inside double quotes', () => {
  assert.equal(sh('printf %s "msg: {{ x }}!"', { x: '$(echo INJECTED) `echo INJECTED`' }), 'msg: $(echo INJECTED) `echo INJECTED`!')
  assert.equal(sh('printf %s "a\\"{{ x }}"', { x: '$(echo INJECTED)' }), 'a"$(echo INJECTED)')
})

test('renderShellCommand: a hole inside single quotes is refused', () => {
  assert.throws(() => renderShellCommand("echo '{{ x }}'", { x: 'a' }), /\{\{ x \}\} is inside '…' quotes: remove them, values are passed safely as they are/)
  assert.doesNotThrow(() => renderShellCommand("echo 'a' {{ x }} \\'{{ x }}", { x: 'a' }))
})

test('renderShellCommand: two holes, quotes and newlines in a value', () => {
  assert.equal(sh('printf %s-%s {{ a }} "{{ b }}"', { a: 'x;echo INJECTED', b: `it's "q"\nline2` }), `x;echo INJECTED-it's "q"\nline2`)
  assert.deepEqual(renderShellCommand('{{ a }} {{ a }}', { a: 1 }).env, { TREK_WF_1: '1', TREK_WF_2: '1' })
  assert.throws(() => renderShellCommand('x {{ y }}', { y: null }), /\{\{ y \}\} is empty in this run/)
  assert.equal(sh('printf %s {{ l }}', { l: ['a', 'b'] }), 'a, b')
})

test('checkShellTemplate: the template problems plus single-quoted holes', () => {
  const found = checkShellTemplate("echo '{{ ticket.id }}' {{ nope }}", scope)
  assert.deepEqual(found.map((p) => [p.message, p.at]), [["{{ ticket.id }} is inside '…' quotes: remove them, values are passed safely as they are", 6], ['unknown property nope', 23]])
  assert.deepEqual(checkShellTemplate('echo "{{ ticket.id }}" {{ worktree.branch }}', scope), [])
})
