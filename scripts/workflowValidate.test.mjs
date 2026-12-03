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

import { validateWorkflow, scopeAt, hasErrors } from '../src/shared/workflows/validate.ts'
import { fieldOf } from '../src/shared/workflows/properties.ts'

const edge = (id, from, port, to) => ({ id, from: { node: from, port }, to: { node: to } })
const wf = (nodes, edges, inputs = []) => ({ nodes, edges, inputs })
const messages = (w) => validateWorkflow(w).map((p) => `${p.severity}:${p.nodeId ?? ''}:${p.message}`)

const good = wf(
  [node('t', 'trigger.manual'), node('sh', 'action.shell', { command: 'npm test' }), node('if', 'logic.if', { condition: 'steps.sh.exitCode == 0' }), node('tag', 'action.setTag', { tag: 'ready' }), node('end', 'logic.end')],
  [edge('e1', 't', 'next', 'sh'), edge('e2', 'sh', 'next', 'if'), edge('e3', 'if', 'true', 'tag'), edge('e4', 'if', 'false', 'end'), edge('e5', 'tag', 'next', 'end')]
)

test('validateWorkflow: a good graph has no problems', () => {
  assert.deepEqual(messages(good), [])
  assert.equal(hasErrors([]), false)
})

test('validateWorkflow: trigger, edges and ports', () => {
  assert.deepEqual(messages(wf([node('end', 'logic.end')], [])), ['error::no trigger: add Run by hand', 'warning:end:not reachable from the trigger'])
  const w = structuredClone(good)
  w.edges = w.edges.filter((e) => e.id !== 'e4')
  w.edges.push(edge('e6', 'sh', 'next', 'end'), edge('e7', 'if', 'maybe', 'end'))
  assert.deepEqual(messages(w), [
    'error:sh:port next has two connections',
    'error:if:if has no port maybe',
    'error:if:false isn\'t connected: connect it to the next step or to End'
  ])
})

test('validateWorkflow: loops need a Wait', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('if', 'logic.if', { condition: 'steps.a.exitCode == 0' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'a'), edge('e2', 'a', 'next', 'if'), edge('e3', 'if', 'true', 'end'), edge('e4', 'if', 'false', 'a')]
  )
  assert.deepEqual(messages(w), ['error:a:this loop has no Wait in it', 'error:if:this loop has no Wait in it'])
  w.nodes.push(node('w', 'logic.wait', { minutes: 5 }))
  w.edges = w.edges.filter((e) => e.id !== 'e4').concat(edge('e4', 'if', 'false', 'w'), edge('e5', 'w', 'next', 'a'))
  assert.deepEqual(messages(w), [])
})

test('validateWorkflow: scope is what every path in guarantees', () => {
  const w = wf(
    [node('t', 'trigger.manual', { allowNoWorktree: true }), node('if', 'logic.if', { condition: 'inputs.deep' }), node('sh', 'action.shell', { command: 'x' }), node('mk', 'action.createWorktree', { repositoryId: 'r1', branch: 'wf/{{ inputs.name }}' }), node('note', 'action.setNote', { note: '{{ steps.sh.stdout }}', mode: 'append' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'if'), edge('e2', 'if', 'true', 'mk'), edge('e3', 'mk', 'next', 'sh'), edge('e4', 'if', 'false', 'note'), edge('e5', 'sh', 'next', 'note'), edge('e6', 'note', 'next', 'end')],
    [{ key: 'deep', label: 'Deep', type: 'boolean', required: true }, { key: 'name', label: 'Name', type: 'string', required: true }]
  )
  assert.deepEqual(messages(w), [
    'error:note:unknown property steps.sh',
    'error:note:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'
  ])
  assert.ok(fieldOf(fieldOf(scopeAt(w, 'sh'), 'steps'), 'mk'))
  assert.equal(fieldOf(scopeAt(w, 'sh'), 'worktree').nullable, undefined, 'Create worktree ran on every path to sh')
  assert.equal(fieldOf(scopeAt(w, 'note'), 'worktree').nullable, true)
})

test('validateWorkflow: Send prompt needs its Start agent before it', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('p', 'action.sendPrompt', { from: 'ag', prompt: 'again', wait: false }), node('ag', 'action.startAgent', { prompt: 'go', wait: true }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'p'), edge('e2', 'p', 'next', 'ag'), edge('e3', 'ag', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent step to run before it on every path'])
})
