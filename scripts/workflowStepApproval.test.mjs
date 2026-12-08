// scripts/workflowStepApproval.test.mjs — Approve each step: the gate helper, the engine's gate, the capability
import test from 'node:test'
import assert from 'node:assert/strict'
import { GATE_OPTIONS, isGated, gateWait, isGateWait } from '../src/shared/workflows/stepGate.ts'

test('stepGate: which kinds pause, and the wait they get', () => {
  assert.equal(isGated('trigger.manual'), false)
  assert.equal(isGated('trigger.schedule'), false)
  assert.equal(isGated('logic.end'), false)
  for (const k of ['logic.if', 'logic.wait', 'action.shell', 'action.startAgent', 'decide.request']) assert.equal(isGated(k), true, k)
  assert.deepEqual(GATE_OPTIONS.map((o) => o.key), ['run', 'rest', 'stop'])
  const w = gateWait('build', 'Run command')
  assert.deepEqual(w, { kind: 'decision', gate: true, question: 'Run step build (Run command)?', options: [{ key: 'run', label: 'Run step' }, { key: 'rest', label: 'Run the rest' }, { key: 'stop', label: 'Stop run' }] })
  w.options[0].label = 'changed'
  assert.equal(GATE_OPTIONS[0].label, 'Run step', 'gateWait copies the options')
  assert.equal(isGateWait(w), true)
  assert.equal(isGateWait({ kind: 'decision', question: 'q', options: [] }), false)
  assert.equal(isGateWait(undefined), false)
})
