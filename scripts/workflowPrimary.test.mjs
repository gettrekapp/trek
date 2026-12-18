// scripts/workflowPrimary.test.mjs — Workflows W6b: Promote and Return from primary in the shared model, the editor and the phone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { NODE_DEFS, needsWorktreeOf } from '../src/shared/workflows/registry.ts'
import { MAX_RUN_NOTE, MAX_RUN_NOTES } from '../src/shared/model/workflows.ts'
import { KIND_LINES, PALETTE, defaultConfig, paletteGroups } from '../src/renderer/src/workflowGraph.ts'
import { isPrimaryBlock, ordinal, primaryBlockedText, primaryLines, runBlockedText } from '../src/shared/workflows/runs.ts'
import { PROMOTE_HINT, RETURN_HINT, nodeSummary } from '../src/renderer/src/workflows.ts'
import { stepResult } from '../apps/mobile/src/logic/workflows.ts'

const node = (id, kind, config = {}, extra = {}) => ({ id, kind, position: { x: 0, y: 0 }, config, ...extra })
const edge = (from, port, to) => ({ id: `${from}-${port}`, from: { node: from, port }, to: { node: to } })
const graph = (nodes, edges) => ({ inputs: [], nodes, edges })
/** trigger → steps in a line → end; the manual trigger needs a worktree unless `worktree` is false */
const line = (steps, { worktree = true } = {}) => {
  const nodes = [node('t', 'trigger.manual', worktree ? {} : { allowNoWorktree: true }), ...steps, node('end', 'logic.end')]
  return graph(nodes, nodes.slice(0, -1).map((n, i) => edge(n.id, 'next', nodes[i + 1].id)))
}
const errors = (w) => validateWorkflow(w).filter((p) => p.severity === 'error').map((p) => `${p.nodeId ?? ''}:${p.field ?? ''}:${p.message}`)
const DEFAULTS = { repositoryIds: ['r1'], tagIds: [] }

test('Promote and Return from primary are actions with a next port that need a worktree', () => {
  assert.equal(NODE_DEFS['action.promote'].label, 'Promote')
  assert.equal(NODE_DEFS['action.returnFromPrimary'].label, 'Return from primary')
  for (const k of ['action.promote', 'action.returnFromPrimary']) {
    assert.equal(NODE_DEFS[k].group, 'action', k)
    assert.deepEqual(NODE_DEFS[k].ports({}), ['next'], k)
    assert.equal(needsWorktreeOf(k, {}), true, k)
    assert.equal(NODE_DEFS[k].sideEffects, true, k)
  }
  assert.equal(NODE_DEFS['action.promote'].waits({}), true)
  assert.equal(NODE_DEFS['action.returnFromPrimary'].waits({}), false)
  assert.deepEqual(Object.keys(NODE_DEFS['action.promote'].outputs({})), ['branch', 'notes'])
  assert.deepEqual(Object.keys(NODE_DEFS['action.returnFromPrimary'].outputs({})), ['worktreeId', 'notes'])
  assert.deepEqual([MAX_RUN_NOTES, MAX_RUN_NOTE], [20, 500])
})

test("Promote's wait is 1 to 1440 whole minutes, or the default", () => {
  const check = (c) => NODE_DEFS['action.promote'].check(c).map((p) => p.message)
  assert.deepEqual(check({}), [])
  assert.deepEqual(check({ timeoutMinutes: 1440 }), [])
  assert.deepEqual(check({ timeoutMinutes: 0 }), ['Timeout must be a whole number from 1 to 1440'])
  assert.deepEqual(check({ timeoutMinutes: 2.5 }), ['Timeout must be a whole number from 1 to 1440'])
  assert.deepEqual(NODE_DEFS['action.returnFromPrimary'].check({}), [])
})

test('Return from primary needs some Promote before it on every path', () => {
  const pr = node('pr', 'action.promote')
  const ret = node('ret', 'action.returnFromPrimary')
  const NEEDS = 'ret::Return from primary needs a Promote before it on every path'
  assert.deepEqual(errors(line([pr, ret])), [])
  assert.deepEqual(errors(line([ret])), [NEEDS])
  // A Promote after it doesn't count
  assert.deepEqual(errors(line([ret, pr])), [NEEDS])
  // Promote on one way of an If only
  const forked = graph(
    [node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'true' }), pr, ret, node('end', 'logic.end')],
    [edge('t', 'next', 'if'), edge('if', 'true', 'pr'), edge('pr', 'next', 'ret'), edge('if', 'false', 'ret'), edge('ret', 'next', 'end')]
  )
  assert.deepEqual(errors(forked), [NEEDS])
  // A different Promote on each way of an If: every path has one
  const both = graph(
    [node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'true' }), node('pr1', 'action.promote'), node('pr2', 'action.promote'), ret, node('end', 'logic.end')],
    [edge('t', 'next', 'if'), edge('if', 'true', 'pr1'), edge('if', 'false', 'pr2'), edge('pr1', 'next', 'ret'), edge('pr2', 'next', 'ret'), edge('ret', 'next', 'end')]
  )
  assert.deepEqual(errors(both), [])
  // One way of the If with a Promote, the other going round it: still an error
  const oneWay = graph(
    [node('t', 'trigger.manual'), node('if', 'logic.if', { condition: 'true' }), node('pr1', 'action.promote'), node('sh', 'action.shell', { command: 'true' }), ret, node('end', 'logic.end')],
    [edge('t', 'next', 'if'), edge('if', 'true', 'pr1'), edge('if', 'false', 'sh'), edge('pr1', 'next', 'ret'), edge('sh', 'next', 'ret'), edge('ret', 'next', 'end')]
  )
  assert.deepEqual(errors(oneWay), [NEEDS])
  // A Promote whose errors continue still counts (Return fails at run time when it failed)
  assert.deepEqual(errors(line([node('pr', 'action.promote', {}, { onError: 'continue' }), ret])), [])
  // A loop after the Promote (Wait → If → back to the Wait), its exit to the Return: every path passed the Promote
  const loopAfter = graph(
    [node('t', 'trigger.manual'), pr, node('wait', 'logic.wait', { minutes: 1 }), node('if', 'logic.if', { condition: 'true' }), ret, node('end', 'logic.end')],
    [edge('t', 'next', 'pr'), edge('pr', 'next', 'wait'), edge('wait', 'next', 'if'), edge('if', 'true', 'wait'), edge('if', 'false', 'ret'), edge('ret', 'next', 'end')]
  )
  assert.deepEqual(errors(loopAfter), [])
  // A loop whose back edge goes through the Promote into the Wait before it: the first time round, the If's exit
  // reaches the Return without a Promote
  const loopAround = graph(
    [node('t', 'trigger.manual'), node('wait', 'logic.wait', { minutes: 1 }), node('if', 'logic.if', { condition: 'true' }), pr, ret, node('end', 'logic.end')],
    [edge('t', 'next', 'wait'), edge('wait', 'next', 'if'), edge('if', 'true', 'pr'), edge('pr', 'next', 'wait'), edge('if', 'false', 'ret'), edge('ret', 'next', 'end')]
  )
  assert.deepEqual(errors(loopAround), [NEEDS])
  // A Return the trigger can't reach is only "not reachable" (a warning)
  const stray = graph([node('t', 'trigger.manual'), node('end', 'logic.end'), node('ret', 'action.returnFromPrimary')], [edge('t', 'next', 'end'), edge('ret', 'next', 'end')])
  assert.deepEqual(errors(stray), [])
})

test('both need a worktree', () => {
  const NEEDS = 'needs a worktree: turn off "allow runs without a worktree" or add Create worktree before it'
  assert.deepEqual(errors(line([node('pr', 'action.promote'), node('ret', 'action.returnFromPrimary')], { worktree: false })), [`pr::${NEEDS}`, `ret::${NEEDS}`])
})

test('the palette: Promote and Return after Create worktree, offered only with workflowPrimary; defaults and lines', () => {
  const actions = PALETTE.find((g) => g.group === 'action').kinds
  const at = actions.indexOf('action.createWorktree')
  assert.deepEqual(actions.slice(at, at + 3), ['action.createWorktree', 'action.promote', 'action.returnFromPrimary'])
  const offered = (groups) => groups.find((g) => g.group === 'action')?.kinds ?? []
  for (const k of ['action.promote', 'action.returnFromPrimary']) {
    assert.equal(offered(paletteGroups(true, true, true, true, true, true)).includes(k), false, k)
    assert.equal(offered(paletteGroups(true, true, true, true, true, true, true)).includes(k), true, k)
    assert.deepEqual(defaultConfig(k, DEFAULTS), {}, k)
    assert.ok(KIND_LINES[k].length > 0, k)
  }
})

test('ordinal: 1st 2nd 3rd 4th 11th 12th 13th 21st 22nd 101st 111th', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st', '111th'])
})

test("primaryLines: holding the main checkout, moving into it, waiting for it with the run's place when known", () => {
  const held = { repositoryId: 'r1', branch: 'x', mainWorktreeId: 'm', at: 0 }
  assert.deepEqual(primaryLines({ status: 'waiting', primary: held, wait: { kind: 'decision', question: 'q', options: [] } }), ['Holding the main checkout'])
  assert.deepEqual(primaryLines({ status: 'running', primary: { ...held, promoting: true } }), ['Moving x into the main checkout…'])
  assert.deepEqual(primaryLines({ status: 'waiting', wait: { kind: 'primary', repositoryId: 'r1', queuedAt: 0, timeoutAt: 1, position: 2 } }), ['Waiting for the main checkout (2nd in line)'])
  assert.deepEqual(primaryLines({ status: 'waiting', wait: { kind: 'primary', repositoryId: 'r1', queuedAt: 0, timeoutAt: 1 } }), ['Waiting for the main checkout'])
  assert.deepEqual(primaryLines({ status: 'succeeded' }), [])
})

test("the editor's summaries and lines for Promote and Return", () => {
  assert.equal(nodeSummary(node('p', 'action.promote')), 'Waits up to 60 minutes for the main checkout')
  assert.equal(nodeSummary(node('p', 'action.promote', { timeoutMinutes: 5 })), 'Waits up to 5 minutes for the main checkout')
  assert.equal(nodeSummary(node('p', 'action.promote', { timeoutMinutes: 1 })), 'Waits up to 1 minute for the main checkout')
  for (const bad of [0, 1441, -3, 2.5, '30']) assert.equal(nodeSummary(node('p', 'action.promote', { timeoutMinutes: bad })), 'Waits up to 60 minutes for the main checkout', String(bad))
  assert.equal(nodeSummary(node('r', 'action.returnFromPrimary')), 'Back into a worktree')
  assert.equal(PROMOTE_HINT, "Waits until the main checkout is on the default branch (main or master) with no changes, then moves this run's branch there. The worktree folder is removed (its ignored files with it). What removing a worktree tears down by default (a dev stack, a VM) is torn down without asking; the step fails if something running wouldn't be torn down.")
  assert.equal(RETURN_HINT, "Moves the branch back into a new worktree; the main checkout goes back to the default branch. Only this run's sessions move with the branch; the others stay in the main checkout.")
})

test("the phone's step results: promoted <branch>, back in a worktree", () => {
  const run = (s) => ({ steps: [s], snapshot: { nodes: [], edges: [], inputs: [] } })
  assert.equal(stepResult(run({ nodeId: 'p', kind: 'action.promote', status: 'succeeded', outputs: { branch: 'feat', notes: [] }, startedAt: 0 }), 0), 'promoted feat')
  assert.equal(stepResult(run({ nodeId: 'p', kind: 'action.promote', status: 'waiting', startedAt: 0 }), 0), '')
  assert.equal(stepResult(run({ nodeId: 'p', kind: 'action.promote', status: 'failed', startedAt: 0 }), 0), '')
  assert.equal(stepResult(run({ nodeId: 'r', kind: 'action.returnFromPrimary', status: 'succeeded', outputs: { worktreeId: 'w', notes: [] }, startedAt: 0 }), 0), 'back in a worktree')
  assert.equal(stepResult(run({ nodeId: 'r', kind: 'action.returnFromPrimary', status: 'failed', startedAt: 0 }), 0), '')
})

test('stack steps: offered only with stackLimit; ids; summaries', async () => {
  const { newNodeId } = await import('../src/renderer/src/workflowGraph.ts')
  const kinds = (g) => g.flatMap((x) => x.kinds)
  assert.ok(!kinds(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true, true)).includes('action.startStack'))
  assert.ok(kinds(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true, true, true)).includes('action.startStack'))
  assert.ok(kinds(paletteGroups(true, true, true, true, true, true, true, true, true, true, true, true, true, true)).includes('action.stopStack'))
  assert.equal(newNodeId('action.startStack', []), 'stack1')
  assert.equal(newNodeId('action.stopStack', []), 'stopStack1')
  const n = (kind, config = {}) => ({ id: 'a', kind, position: { x: 0, y: 0 }, config })
  assert.equal(nodeSummary(n('action.startStack')), 'Waits up to 60 minutes for a slot')
  assert.equal(nodeSummary(n('action.startStack', { timeoutMinutes: 1, keepRunning: true })), 'Waits up to 1 minute for a slot · keeps running')
  assert.equal(nodeSummary(n('action.stopStack')), 'Stops the dev stack')
})

test("the phone's step results: started <slug>, already up, stopped", () => {
  const run = (step) => ({ steps: [step] })
  const s = (kind, outputs) => run({ nodeId: 'p', kind, status: 'succeeded', outputs, startedAt: 0 })
  assert.equal(stepResult(s('action.startStack', { started: true, slug: 'x' }), 0), 'started x')
  assert.equal(stepResult(s('action.startStack', { started: false }), 0), 'already up')
  assert.equal(stepResult(s('action.stopStack', { wasRunning: false }), 0), 'already stopped')
  assert.equal(stepResult(s('action.stopStack', { wasRunning: true }), 0), 'stopped')
})

test('primaryBlockedText: what blocks a Promote waiting for the main checkout; nothing for busy, free or unknown', () => {
  assert.equal(primaryBlockedText({ reason: 'changes', count: 1 }), 'Blocked: the main checkout has 1 uncommitted change. Commit, stash or discard them to let the promote go.')
  assert.equal(primaryBlockedText({ reason: 'changes', count: 3 }), 'Blocked: the main checkout has 3 uncommitted changes. Commit, stash or discard them to let the promote go.')
  assert.equal(primaryBlockedText({ reason: 'branch', branch: 'hotfix', want: 'main' }), 'Blocked: the main checkout is on hotfix, not main. Switch it back to let the promote go.')
  assert.equal(primaryBlockedText({ reason: 'branch', branch: null, want: 'main' }), 'Blocked: the main checkout is on a detached HEAD, not main. Switch it back to let the promote go.')
  assert.equal(primaryBlockedText({ reason: 'missing' }), "Blocked: the main checkout's folder is missing.")
  assert.equal(primaryBlockedText({ reason: 'busy' }), null)
  assert.equal(primaryBlockedText(undefined), null)
  const runs = [{ id: 'a', blocked: { reason: 'changes', count: 2 } }, { id: 'b' }]
  assert.match(runBlockedText('a', runs), /2 uncommitted changes/)
  assert.equal(runBlockedText('b', runs), null)
  assert.equal(runBlockedText('a', undefined), null)
})

test('isPrimaryBlock: the wire shapes only', () => {
  for (const ok of [{ reason: 'changes', count: 0 }, { reason: 'branch', branch: null, want: 'main' }, { reason: 'branch', branch: 'x', want: 'main' }, { reason: 'missing' }, { reason: 'busy' }]) assert.equal(isPrimaryBlock(ok), true, JSON.stringify(ok))
  for (const bad of [null, 'changes', {}, { reason: 'changes' }, { reason: 'changes', count: 1.5 }, { reason: 'branch', branch: 'x' }, { reason: 'branch', branch: 3, want: 'main' }, { reason: 'other' }]) assert.equal(isPrimaryBlock(bad), false, JSON.stringify(bad))
})
