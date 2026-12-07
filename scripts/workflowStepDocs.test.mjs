// scripts/workflowStepDocs.test.mjs — the step catalog's docs (src/shared/workflows/stepDocs.ts) against the registry
import test from 'node:test'
import assert from 'node:assert/strict'
import { NODE_DEFS, portsOf } from '../src/shared/workflows/registry.ts'
import { validateWorkflow } from '../src/shared/workflows/validate.ts'
import { STEP_DOCS, STEP_RULES } from '../src/shared/workflows/stepDocs.ts'

const KINDS = Object.keys(NODE_DEFS)
/** The kinds documented so far (all of them once Task 3 is done; the first test fails until then) */
const DOCUMENTED = KINDS.filter((k) => STEP_DOCS[k])
const at = { x: 0, y: 0 }

/**
 * A minimal workflow around one step: a trigger alone (→ End), or Run by hand → Start agent `agent1` → the step,
 * every required port of the step wired to End. `agent1` is there so Send prompt, Work through findings and
 * templates can name a session step before them.
 */
function graphFor(kind, config) {
  const def = NODE_DEFS[kind]
  const step = { id: 'step', kind, position: at, config }
  const end = { id: 'end', kind: 'logic.end', position: at, config: {} }
  const optional = def.optionalPorts?.(config) ?? []
  const wired = portsOf(step).filter((p) => !optional.includes(p)).map((port) => ({ id: `step-${port}`, from: { node: 'step', port }, to: { node: 'end' } }))
  if (def.group === 'trigger') return { nodes: [step, end], edges: wired, inputs: [] }
  // Return from primary needs a Promote before it on every path
  const promote = kind === 'action.returnFromPrimary'
  return {
    nodes: [
      { id: 't', kind: 'trigger.manual', position: at, config: {} },
      { id: 'agent1', kind: 'action.startAgent', position: at, config: { prompt: 'Review the branch', wait: true } },
      ...(promote ? [{ id: 'promote1', kind: 'action.promote', position: at, config: {} }] : []),
      step, end
    ],
    edges: [
      { id: 't-next', from: { node: 't', port: 'next' }, to: { node: 'agent1' } },
      ...(promote
        ? [
            { id: 'agent1-next', from: { node: 'agent1', port: 'next' }, to: { node: 'promote1' } },
            { id: 'promote1-next', from: { node: 'promote1', port: 'next' }, to: { node: 'step' } }
          ]
        : [{ id: 'agent1-next', from: { node: 'agent1', port: 'next' }, to: { node: 'step' } }]),
      ...wired
    ],
    inputs: []
  }
}

test('every step kind has docs: a summary, fields and an example', () => {
  assert.deepEqual(Object.keys(STEP_DOCS).sort(), [...KINDS].sort())
  for (const kind of DOCUMENTED) {
    const d = STEP_DOCS[kind]
    assert.ok(d.summary.length > 10 && d.summary.length <= 200, `${kind}: summary`)
    assert.ok(Array.isArray(d.fields), `${kind}: fields`)
    for (const f of d.fields) assert.ok(f.name && f.type && f.description && typeof f.required === 'boolean', `${kind}.${f.name}`)
    assert.equal(new Set(d.fields.map((f) => f.name)).size, d.fields.length, `${kind}: a field twice`)
  }
})

test("each kind's example validates with no errors in a minimal workflow", () => {
  for (const kind of DOCUMENTED) {
    const errors = validateWorkflow(graphFor(kind, STEP_DOCS[kind].example)).filter((p) => p.severity === 'error')
    assert.deepEqual(errors, [], `${kind}: ${JSON.stringify(errors)}`)
  }
})

test("every field the step's check reports, and every field of its example, is documented", () => {
  for (const kind of DOCUMENTED) {
    const documented = new Set(STEP_DOCS[kind].fields.map((f) => f.name))
    const reported = NODE_DEFS[kind].check({}).map((p) => p.field?.split('.')[0]).filter(Boolean)
    for (const f of [...reported, ...Object.keys(STEP_DOCS[kind].example)]) assert.ok(documented.has(f), `${kind}: ${f} isn't documented`)
  }
})

test('the rules name the graph shape, ids, limits, expressions and settings', () => {
  for (const key of ['graph', 'ids', 'limits', 'expressions', 'templates', 'scope', 'settings', 'onError']) assert.equal(typeof STEP_RULES[key], 'string', key)
  assert.match(STEP_RULES.limits, /200/)
})
