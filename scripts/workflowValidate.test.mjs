// scripts/workflowValidate.test.mjs — the node registry (registry.ts) and graph validation (validate.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf, isNodeKind } from '../src/shared/workflows/registry.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })

test('registry: every kind is defined, ports follow config and onError', () => {
  assert.equal(isNodeKind('action.shell'), true)
  assert.equal(isNodeKind('nope'), false)
  assert.deepEqual(portsOf(node('i', 'logic.if', { condition: 'true' })), ['true', 'false'])
  assert.deepEqual(portsOf(node('s', 'action.shell', { command: 'ls' }, { onError: 'route' })), ['next', 'error'])
  assert.deepEqual(portsOf(node('e', 'logic.end')), [])
  assert.deepEqual(Object.keys(NODE_DEFS['action.shell'].outputs({ command: 'x' })), ['exitCode', 'stdout', 'stderr'])
  assert.deepEqual(NODE_DEFS['action.shell'].check({}).map((p) => [p.field, p.message]), [['command', 'Command is empty']])
  assert.deepEqual(NODE_DEFS['logic.wait'].check({ minutes: 0 }).map((p) => p.message), ['Minutes must be a whole number from 1 to 10080'])
  assert.equal(NODE_DEFS['action.startAgent'].waits({ wait: false }), false)
})
