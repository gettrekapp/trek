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

const note = (id) => node(id, 'action.setNote', { note: '{{ steps.sh.error }}', mode: 'replace' })
const shellThen = (onError, rest, restEdges) =>
  wf([node('t', 'trigger.manual'), node('sh', 'action.shell', { command: 'x' }, { onError }), ...rest], [edge('e1', 't', 'next', 'sh'), ...restEdges])

test('scope: every step has error; continue and error edges make outputs nullable', () => {
  const w = shellThen('continue', [note('n'), node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'n'), edge('e3', 'n', 'next', 'end')])
  assert.deepEqual(messages(w), [])
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(w, 'n'), 'steps'), 'sh'), 'stdout').nullable, true)
  const f = shellThen(undefined, [note('n'), node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'n'), edge('e3', 'n', 'next', 'end')])
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(f, 'n'), 'steps'), 'sh'), 'stdout').nullable, undefined)
  assert.equal(fieldOf(fieldOf(fieldOf(scopeAt(f, 'n'), 'steps'), 'sh'), 'error').nullable, true)
})

test('scope: a routed Create worktree does not guarantee a worktree', () => {
  const w = wf(
    [node('t', 'trigger.manual', { allowNoWorktree: true }), node('mk', 'action.createWorktree', { repositoryId: 'r', branch: 'b' }, { onError: 'route' }), node('n', 'action.setNote', { note: '{{ steps.mk.error }}', mode: 'replace' }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'mk'), edge('e2', 'mk', 'next', 'end'), edge('e3', 'mk', 'error', 'n'), edge('e4', 'n', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:n:needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'])
})

test('Send prompt: a routed Start agent is not guaranteed', () => {
  const w = wf(
    [node('t', 'trigger.manual'), node('ag', 'action.startAgent', { prompt: 'go', wait: false }, { onError: 'route' }), node('p', 'action.sendPrompt', { from: 'ag', prompt: '{{ steps.ag.error }}', wait: false }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'ag'), edge('e2', 'ag', 'next', 'end'), edge('e3', 'ag', 'error', 'p'), edge('e4', 'p', 'next', 'end')]
  )
  assert.deepEqual(messages(w), ['error:p:Send prompt needs that Start agent step to run before it on every path'])
})

test('validateWorkflow: error port, stray nodes, odd drafts', () => {
  const w = shellThen('route', [node('end', 'logic.end')], [edge('e2', 'sh', 'next', 'end')])
  assert.deepEqual(messages(w), ["error:sh:error isn't connected: connect it to the next step or to End"])
  w.edges.push(edge('e3', 'sh', 'error', 'end'))
  assert.deepEqual(messages(w), [])

  const stray = structuredClone(good)
  stray.nodes.push(node('x', 'action.shell', { command: 'y' }))
  stray.edges.push(edge('e9', 'x', 'next', 'end'))
  assert.deepEqual(messages(stray), ['warning:x:not reachable from the trigger'])
  assert.ok(fieldOf(fieldOf(scopeAt(stray, 'end'), 'steps'), 'sh'))

  const loop = wf(
    [node('t', 'trigger.manual'), node('a', 'action.shell', { command: 'x' }), node('if', 'logic.if', { condition: 'steps.a.exitCode == 0' }), node('w', 'logic.wait', { minutes: 1 }), node('end', 'logic.end')],
    [edge('e1', 't', 'next', 'a'), edge('e2', 'a', 'next', 'if'), edge('e3', 'if', 'true', 'end'), edge('e4', 'if', 'false', 'w'), edge('e5', 'w', 'next', 'a')]
  )
  assert.deepEqual(messages(loop), [])
  assert.equal(fieldOf(fieldOf(scopeAt(loop, 'a'), 'steps'), 'a'), undefined)
  assert.ok(fieldOf(fieldOf(scopeAt(loop, 'if'), 'steps'), 'a'))

})

test('validateWorkflow: edge messages, empty from, config-less nodes', () => {
  const msgs = (nodes, edges) => validateWorkflow(wf(nodes, edges)).map((p) => p.message)
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('t2', 'trigger.manual')], []), ["next isn't connected: connect it to the next step or to End", 'only one trigger per workflow'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('end', 'logic.end')], [edge('e1', 't', 'next', 'end'), edge('e2', 'end', 'next', 'gone')]), ['connection to a step that is gone'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('b', 'bogus')], [edge('e1', 't', 'next', 'b')]), ['connection to an unknown step', "next isn't connected: connect it to the next step or to End", 'unknown step kind bogus'])
  assert.deepEqual(msgs([node('t', 'trigger.manual'), node('s', 'action.shell', { command: 'x' })], [edge('e1', 't', 'next', 's'), edge('e2', 's', 'next', 't')]), ['nothing can lead into the trigger', "next isn't connected: connect it to the next step or to End"])
  const p = wf([node('t', 'trigger.manual'), node('p', 'action.sendPrompt', { from: '', prompt: 'x', wait: false }), node('end', 'logic.end')], [edge('e1', 't', 'next', 'p'), edge('e2', 'p', 'next', 'end')])
  assert.deepEqual(validateWorkflow(p).map((x) => x.message), ['Session is empty'])
  const bad = wf([node('t', 'trigger.manual'), { id: 'x', kind: 'action.shell', position: { x: 0, y: 0 } }], [edge('e1', 't', 'next', 'x')])
  assert.doesNotThrow(() => validateWorkflow(bad))
  assert.doesNotThrow(() => scopeAt(bad, 'x'))
})

test('validateWorkflow: a single-quoted hole in a shell command is a problem on command', () => {
  const w = wf([node('t', 'trigger.manual'), node('s', 'action.shell', { command: "echo '{{ worktree.branch }}'" }), node('end', 'logic.end')], [edge('e1', 't', 'next', 's'), edge('e2', 's', 'next', 'end')])
  const found = validateWorkflow(w).filter((p) => p.field === 'command')
  assert.equal(found.length, 1)
  assert.match(found[0].message, /is inside '…' quotes/)
})

test('validateWorkflow: continue on error needs a step with one way out', () => {
  const w = structuredClone(good)
  w.nodes.find((n) => n.id === 'if').onError = 'continue'
  assert.deepEqual(validateWorkflow(w).map((p) => [p.severity, p.nodeId, p.field, p.message]), [
    ['error', 'if', 'onError', '"continue on error" needs a step with one way out: use route instead']
  ])
  w.nodes.find((n) => n.id === 'sh').onError = 'continue'
  w.nodes.find((n) => n.id === 'if').onError = undefined
  assert.deepEqual(messages(w), [])
})

test('onError on the trigger is a warning: it is ignored', () => {
  for (const onError of ['fail', 'continue', 'route']) {
    const w = wf([node('t', 'trigger.manual', {}, { onError }), node('end', 'logic.end')], [edge('e1', 't', 'next', 'end')])
    assert.deepEqual(validateWorkflow(w).map((p) => [p.severity, p.nodeId, p.field, p.message]), [['warning', 't', 'onError', 'a trigger has no error handling: onError is ignored']], onError)
  }
})
