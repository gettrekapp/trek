// scripts/workflowScope.test.mjs — what the inspector's expression fields know (src/renderer/src/workflowScope.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { T } from '../src/shared/workflows/properties.ts'
import { LIVE_FIELD, applyCompletion, completionAt, fieldProblems, scopeForStep, scopePaths, sessionSources } from '../src/renderer/src/workflowScope.ts'

const node = (id, kind, config = {}) => ({ id, kind, position: { x: 0, y: 0 }, config })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const draft = (over = {}) => ({
  inputs: [{ key: 'env', label: 'Env', type: 'enum', options: ['dev', 'prod'], required: true }],
  nodes: [node('trigger', 'trigger.manual'), node('shell1', 'action.shell', { command: 'ls' }), node('if1', 'logic.if', { condition: '' }), node('end', 'logic.end'), node('lonely', 'action.setNote', { mode: 'replace', note: '' })],
  edges: [edge('trigger', 'next', 'shell1'), edge('shell1', 'next', 'if1'), edge('if1', 'true', 'end'), edge('if1', 'false', 'end')],
  ...over
})

test('scopeForStep: the steps before it; a step the trigger cannot reach gets the scope with no steps', () => {
  const at = scopeForStep(draft(), 'if1')
  // The trigger ran before it too (it has no outputs, so scopePaths lists nothing of it)
  assert.deepEqual(Object.keys(at.fields.steps.fields), ['trigger', 'shell1'])
  const lonely = scopeForStep(draft(), 'lonely')
  assert.deepEqual(Object.keys(lonely.fields.steps.fields), [])
  assert.equal(lonely.fields.worktree.nullable, undefined)
  const noWt = draft({ nodes: draft().nodes.map((n) => (n.id === 'trigger' ? { ...n, config: { allowNoWorktree: true } } : n)) })
  assert.equal(scopeForStep(noWt, 'lonely').fields.worktree.nullable, true)
})

test('scopePaths: leaves in scope order with their types; no steps.*.error, no trigger.kind; empty-able via a nullable object', () => {
  const paths = scopePaths(scopeForStep(draft(), 'if1'))
  const names = paths.map((p) => p.path)
  assert.ok(names.includes('worktree.branch'))
  assert.ok(names.includes('ticket.id'))
  assert.ok(names.includes('steps.shell1.exitCode'))
  assert.ok(names.includes('inputs.env'))
  assert.ok(names.includes('trigger.by'))
  assert.equal(names.includes('trigger.kind'), false)
  assert.equal(names.includes('steps.shell1.error'), false)
  assert.equal(names.includes('worktree'), false)
  assert.equal(paths.find((p) => p.path === 'ticket.id').label, 'text or empty')
  assert.equal(paths.find((p) => p.path === 'worktree.branch').label, 'text')
  assert.equal(paths.find((p) => p.path === 'inputs.env').label, 'one of dev, prod')
  assert.equal(paths.find((p) => p.path === 'steps.shell1.exitCode').label, 'number')
})

const paths = scopePaths(scopeForStep(draft(), 'if1'))

test('completionAt (template): inside an open {{ }}, the paths that start with what is typed, then those that contain it', () => {
  const text = 'Fix {{ tick'
  const c = completionAt(text, text.length, paths, 'template')
  assert.deepEqual([c.from, c.to], [7, 11])
  assert.deepEqual(c.items.map((i) => i.path), ['ticket.id', 'ticket.title', 'ticket.description', 'ticket.status', 'ticket.statusKind', 'ticket.assignee', 'ticket.assignedToMe', 'ticket.labels', 'ticket.priority', 'ticket.url', 'ticket.branchName', 'ticket.pullRequests', 'ticket.prCount', 'ticket.pr'])
  const branch = completionAt('{{ br', 5, paths, 'template')
  assert.deepEqual(branch.items.map((i) => i.path), ['worktree.branch', 'ticket.branchName'])
  assert.equal(completionAt('no hole here', 5, paths, 'template'), null)
  assert.equal(completionAt('{{ ticket.id }} and more', 20, paths, 'template'), null)
  assert.equal(completionAt('{{ ticket.id', 12, paths, 'template'), null) // already the one match
  assert.equal(completionAt('{{ a b', 6, paths, 'template'), null)
  // Just opened: everything, capped at 50
  assert.ok(completionAt('{{', 2, paths, 'template').items.length > 3)
})

test('completionAt (expr): the word at the caret, not inside quotes, not a number', () => {
  const text = 'steps.sh'
  const c = completionAt(text, text.length, paths, 'expr')
  assert.deepEqual([c.from, c.to], [0, 8])
  assert.deepEqual(c.items.map((i) => i.path), ['steps.shell1.exitCode', 'steps.shell1.stdout', 'steps.shell1.stderr', 'steps.shell1.passes'])
  assert.equal(completionAt('x == "tick', 10, paths, 'expr'), null)
  assert.equal(completionAt('x == 12', 7, paths, 'expr'), null)
  assert.equal(completionAt('', 0, paths, 'expr'), null)
  // The rest of the word after the caret is replaced too
  const mid = completionAt('inp == 1', 2, paths, 'expr')
  assert.deepEqual([mid.from, mid.to], [0, 3])
})

test('applyCompletion: puts the path in, closes an open hole, leaves the caret after it', () => {
  const tpl = 'Fix {{ tick'
  assert.deepEqual(applyCompletion(tpl, completionAt(tpl, tpl.length, paths, 'template'), 'ticket.id', 'template'), { text: 'Fix {{ ticket.id }}', caret: 19 })
  const tight = 'Fix {{tick'
  assert.deepEqual(applyCompletion(tight, completionAt(tight, tight.length, paths, 'template'), 'ticket.id', 'template'), { text: 'Fix {{ ticket.id }}', caret: 19 })
  const closed = '{{ tick }} done'
  assert.deepEqual(applyCompletion(closed, completionAt(closed, 7, paths, 'template'), 'ticket.id', 'template'), { text: '{{ ticket.id }} done', caret: 12 })
  const ex = 'steps.sh == 0'
  assert.deepEqual(applyCompletion(ex, completionAt(ex, 8, paths, 'expr'), 'steps.shell1.exitCode', 'expr'), { text: 'steps.shell1.exitCode == 0', caret: 21 })
})

test('fieldProblems: the checker\'s problems with where they are; empty text has none', () => {
  const scope = scopeForStep(draft(), 'if1')
  assert.deepEqual(fieldProblems('expr', '', scope), [])
  assert.deepEqual(fieldProblems('expr', 'steps.shell1.exitCode == 0', scope), [])
  const bad = fieldProblems('expr', 'steps.nope.x == 1', scope)
  assert.deepEqual(bad, [{ message: 'unknown property steps.nope', at: 0, near: 'steps.nope.x == 1' }])
  const tpl = fieldProblems('template', 'Hi {{ ticket.idd }}', scope)
  assert.equal(tpl[0].message, 'unknown property ticket.idd')
  assert.equal(tpl[0].at, 3)
  const long = fieldProblems('expr', 'inputs.env == "staging" && steps.shell1.exitCode == 0', scope)
  assert.equal(long[0].near, '"staging" && steps.shell…')
  assert.ok(fieldProblems('shell', 'echo {{ nope.x }}', scope).length > 0)
})

test('sessionSources: Start agent steps that succeeded on every path in', () => {
  const d = {
    inputs: [],
    nodes: [node('trigger', 'trigger.manual'), node('agent1', 'action.startAgent', { prompt: 'p', title: 'Review' }), node('prompt1', 'action.sendPrompt', { from: '', prompt: 'x' }), node('agent2', 'action.startAgent', { prompt: 'q' }), node('end', 'logic.end')],
    edges: [edge('trigger', 'next', 'agent1'), edge('agent1', 'next', 'prompt1'), edge('prompt1', 'next', 'agent2'), edge('agent2', 'next', 'end')]
  }
  assert.deepEqual(sessionSources(d, 'prompt1'), [{ id: 'agent1', label: 'Review · agent1' }])
  assert.deepEqual(sessionSources(d, 'end').map((s) => s.label), ['Review · agent1', 'Start agent · agent2'])
  assert.deepEqual(sessionSources(d, 'nope'), [])
  // A continue-on-error agent may not have a session
  const cont = { ...d, nodes: d.nodes.map((n) => (n.id === 'agent1' ? { ...n, onError: 'continue' } : n)) }
  assert.deepEqual(sessionSources(cont, 'prompt1'), [])
})

test('sessionSources (W6a): Run quick button steps too, by their title or kind', () => {
  const d = {
    inputs: [],
    nodes: [node('trigger', 'trigger.manual'), node('button1', 'action.quickButton', { buttonId: 'qb1', where: 'new' }), node('agent1', 'action.startAgent', { prompt: 'p' }), node('prompt1', 'action.sendPrompt', { from: '', prompt: 'x' }), node('end', 'logic.end')],
    edges: [edge('trigger', 'next', 'button1'), edge('button1', 'next', 'agent1'), edge('agent1', 'next', 'prompt1'), edge('prompt1', 'next', 'end')]
  }
  assert.deepEqual(sessionSources(d, 'prompt1'), [{ id: 'button1', label: 'Run quick button · button1' }, { id: 'agent1', label: 'Start agent · agent1' }])
  const titled = { ...d, nodes: d.nodes.map((n) => (n.id === 'button1' ? { ...n, config: { ...n.config, title: 'Plan' } } : n)) }
  assert.equal(sessionSources(titled, 'prompt1')[0].label, 'Plan · button1')
})

test('completionAt (expr): nothing in operator position, after a value and a space', () => {
  const paths = scopePaths(scopeForStep(draft(), 'if1'))
  assert.equal(completionAt('inputs.env in', 13, paths, 'expr'), null)
  assert.equal(completionAt('inputs.env contains', 19, paths, 'expr'), null)
  assert.equal(completionAt('(inputs.env) in', 15, paths, 'expr'), null)
  assert.equal(completionAt('inputs.env == "a" in', 20, paths, 'expr'), null)
  // After an operator it still completes
  assert.ok(completionAt('inputs.env == "a" && inp', 24, paths, 'expr'))
  assert.ok(completionAt('inp', 3, paths, 'expr'))
})

test('applyCompletion (template): a single } or a tight }} becomes " }}"', () => {
  const paths = scopePaths(scopeForStep(draft(), 'if1'))
  const run = (text, caret) => {
    const c = completionAt(text, caret, paths, 'template')
    return applyCompletion(text, c, c.items[0].path, 'template')
  }
  const a = run('{{ inp}', 6)
  assert.match(a.text, /^\{\{ \S+ \}\}$/)
  assert.equal(a.caret, a.text.length - 3)
  const b = run('{{ }}', 3)
  assert.match(b.text, /^\{\{ \S+ \}\}$/)
  const c = run('{{inp}}', 5)
  assert.match(c.text, /^\{\{ \S+ \}\}$/)
  const d = run('{{ inp', 6)
  assert.match(d.text, /^\{\{ \S+ \}\}$/)
})

test('completionAt (expr): a property is valid after contains and in', () => {
  const paths = scopePaths(scopeForStep(draft(), 'if1'))
  assert.ok(completionAt('steps.shell1.stdout contains inp', 32, paths, 'expr'))
  assert.ok(completionAt('inputs.env in inp', 17, paths, 'expr'))
  assert.equal(completionAt('inputs.env in', 13, paths, 'expr'), null)
})

test('W5: a remote field is labelled as read when the step runs; local fields are not', () => {
  const paths = scopePaths(scopeForStep({ inputs: [], nodes: [{ id: 't', kind: 'trigger.manual', position: { x: 0, y: 0 }, config: {} }], edges: [] }, 't'))
  const of = (path) => paths.find((p) => p.path === path)
  assert.equal(LIVE_FIELD, 'read when this step runs')
  assert.deepEqual([of('ticket.status').live, of('pr.checks').live], [true, true])
  assert.deepEqual([of('ticket.id').live, of('pr.url').live, of('worktree.branch').live], [false, false, false])
  // The label stays the plain type: the live note is its own line
  assert.doesNotMatch(of('pr.checks').label, /read when/)
  // A bare root is never live (only its fields are read): a scope with `ticket` as a leaf
  assert.deepEqual(scopePaths(T.object({ ticket: T.string, pr: T.string })).map((p) => [p.path, p.live]), [['ticket', false], ['pr', false]])
})
