// scripts/workflowStepDocs.test.mjs — the step catalog's docs (src/shared/workflows/stepDocs.ts) against the registry
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf } from '../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { MAX_WORKFLOW_NODES } from '../src/shared/model/workflows.ts'
import { STEP_DOCS, STEP_RULES } from '../src/shared/workflows/stepDocs.ts'

const KINDS = Object.keys(NODE_DEFS)
const at = { x: 0, y: 0 }

/**
 * A minimal workflow around one step: a trigger alone (→ End), or Run by hand → Start agent `agent1` → the step,
 * every required port of the step wired to End. `agent1` is there so Send prompt, Work through findings and
 * templates can name a session step before them; `withAgents` adds a Start agents step `agents1` (agents a and b) after it.
 */
function graphFor(kind, config, withAgents = false) {
  const def = NODE_DEFS[kind]
  const step = { id: 'step', kind, position: at, config }
  const end = { id: 'end', kind: 'logic.end', position: at, config: {} }
  const optional = def.optionalPorts?.(config) ?? []
  const wired = portsOf(step).filter((p) => !optional.includes(p)).map((port) => ({ id: `step-${port}`, from: { node: 'step', port }, to: { node: 'end' } }))
  if (def.group === 'trigger') return { nodes: [step, end], edges: wired, inputs: [] }
  const before = [
    { id: 't', kind: 'trigger.manual', position: at, config: {} },
    { id: 'agent1', kind: 'action.startAgent', position: at, config: { prompt: 'Review the branch', wait: true } },
    ...(withAgents ? [{ id: 'agents1', kind: 'action.startAgents', position: at, config: { agents: [{ key: 'a', prompt: 'One' }, { key: 'b', prompt: 'Two' }], wait: true } }] : []),
    // Return from primary needs a Promote before it on every path
    ...(kind === 'action.returnFromPrimary' ? [{ id: 'promote1', kind: 'action.promote', position: at, config: {} }] : [])
  ]
  const chain = [...before, step]
  return {
    nodes: [...chain, end],
    edges: [...chain.slice(0, -1).map((n, i) => ({ id: `${n.id}-next`, from: { node: n.id, port: 'next' }, to: { node: chain[i + 1].id } })), ...wired],
    inputs: []
  }
}

test('every step kind has docs: a summary, fields and an example', () => {
  assert.deepEqual(Object.keys(STEP_DOCS).sort(), [...KINDS].sort())
  for (const kind of KINDS) {
    const d = STEP_DOCS[kind]
    assert.ok(d.summary.length > 10 && d.summary.length <= 200, `${kind}: summary`)
    assert.ok(Array.isArray(d.fields), `${kind}: fields`)
    for (const field of d.fields) assert.ok(field.name && field.type && field.description && typeof field.required === 'boolean', `${kind}.${field.name}`)
    assert.equal(new Set(d.fields.map((f) => f.name)).size, d.fields.length, `${kind}: a field twice`)
  }
})

test("each kind's example validates with no errors in a minimal workflow", () => {
  for (const kind of KINDS) {
    const errors = validateWorkflow(graphFor(kind, STEP_DOCS[kind].example)).filter((p) => p.severity === 'error')
    assert.deepEqual(errors, [], `${kind}: ${JSON.stringify(errors)}`)
  }
})

test("every field the step's check reports, and every field of its example, is documented", () => {
  for (const kind of KINDS) {
    const documented = new Set(STEP_DOCS[kind].fields.map((f) => f.name))
    const reported = NODE_DEFS[kind].check({}).map((p) => p.field?.split('.')[0]).filter(Boolean)
    for (const name of [...reported, ...Object.keys(STEP_DOCS[kind].example)]) assert.ok(documented.has(name), `${kind}: ${name} isn't documented`)
  }
})

test('the rules name the graph shape, ids, limits, expressions and settings', () => {
  for (const key of ['graph', 'ids', 'limits', 'expressions', 'templates', 'scope', 'settings', 'onError']) assert.equal(typeof STEP_RULES[key], 'string', key)
  assert.ok(STEP_RULES.limits.includes(String(MAX_WORKFLOW_NODES)))
})

/** Fields documented required that check({}) doesn't report (conditionally required): none today; name each with its reason */
const CONDITIONALLY_REQUIRED = {}

test('every field documented as required is reported by check({})', () => {
  for (const kind of KINDS) {
    const reported = new Set(NODE_DEFS[kind].check({}).map((p) => p.field?.split('.')[0]).filter(Boolean))
    const allowed = new Set(CONDITIONALLY_REQUIRED[kind] ?? [])
    for (const field of STEP_DOCS[kind].fields) {
      if (field.required && !allowed.has(field.name)) assert.ok(reported.has(field.name), `${kind}.${field.name} is documented required but check({}) doesn't report it`)
    }
  }
})

/** Other shapes of the kinds with modes: each validates in the minimal workflow (graphFor) */
const VARIANTS = [
  { kind: 'trigger.ticket', config: { scope: 'any', provider: 'linear', statuses: ['In Review'], assignedToMe: true } },
  { kind: 'trigger.manual', config: { allowNoWorktree: true } },
  { kind: 'trigger.schedule', config: { cron: '0 9 * * 1-5', timeZone: 'UTC', worktree: { repoId: 'repo1', branch: 'main' } } },
  { kind: 'decide.ask', config: { mode: 'yesno', question: 'Ship it?', yesMeans: 'ship', noMeans: 'hold', threshold: 0.6, provider: 'auto', state: [] } },
  { kind: 'decide.ask', config: { mode: 'score', question: 'How risky?', options: [{ key: 'low', description: 'Small' }, { key: 'high', description: 'Large' }], threshold: 0.5, provider: 'jev', state: [] } },
  { kind: 'decide.request', config: { question: 'Go on?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] } },
  { kind: 'action.quickButton', config: { buttonId: 'b1', where: 'global' } },
  { kind: 'action.quickButton', config: { buttonId: 'b1', where: 'step', from: 'agent1' } },
  { kind: 'action.workFindings', config: { from: ['agent1'], where: 'step', stepFrom: 'agent1', prompt: 'Fix {{ finding.title }}' } },
  { kind: 'action.sendPrompt', config: { from: 'agents1', agent: 'a', prompt: 'Go on' }, withAgents: true },
  { kind: 'action.workFindings', config: { from: ['agents1'], where: 'step', stepFrom: 'agents1', agent: 'a', prompt: 'Fix {{ finding.title }}' }, withAgents: true }
]

test('the variants of the kinds validate with no errors', () => {
  for (const { kind, config, withAgents } of VARIANTS) {
    assert.ok(NODE_DEFS[kind], kind)
    const errors = validateWorkflow(graphFor(kind, config, withAgents)).filter((p) => p.severity === 'error')
    assert.deepEqual(errors, [], `${kind} ${JSON.stringify(config)}: ${JSON.stringify(errors)}`)
  }
})

test('session reuse: Start agent and Start agents document reuse and reusePrompt; Close sessions has docs', () => {
  for (const kind of ['action.startAgent', 'action.startAgents']) {
    const names = STEP_DOCS[kind].fields.map((f) => f.name)
    assert.ok(names.includes('reuse') && names.includes('reusePrompt'), kind)
  }
  const close = STEP_DOCS['action.closeSessions']
  assert.deepEqual(close.fields.map((f) => [f.name, f.required]), [['from', true]])
  // The example names agent1, the Start agent step the minimal workflow has before it
  assert.deepEqual(close.example, { from: ['agent1'] })
})

test('2c-1: the Create worktree docs name server and requires, and the scope names worktree.server', () => {
  const doc = STEP_DOCS['action.createWorktree']
  assert.deepEqual(doc.fields.map((f) => f.name).slice(-2), ['server', 'requires'])
  assert.match(STEP_RULES.scope, /worktree\.\* \(id, name, branch, path, server,/)
  assert.match(STEP_RULES.workers, /Decide \(agent\) asks the agent on home\. Quick button text.*Start stack, Stop stack, Promote and Return from primary fail/)
})
