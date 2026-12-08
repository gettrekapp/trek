// Approve each step (PROTOCOL.md, "Workflows", "Approve each step"): the gate a run waits at before a step runs. It is a
// Request-decision wait marked `gate`, so every client that answers decisions answers it. Type-only imports: safe for
// node --test, the daemon and the phone.
import type { NodeKind, RequestOption, WaitCondition } from '../model/workflows.ts'

export const GATE_RUN = 'run'
export const GATE_REST = 'rest'
export const GATE_STOP = 'stop'

export const GATE_OPTIONS: readonly RequestOption[] = [
  { key: GATE_RUN, label: 'Run step' },
  { key: GATE_REST, label: 'Run the rest' },
  { key: GATE_STOP, label: 'Stop run' }
]

/**
 * Whether a run with step approval pauses before a step of this kind: all but the trigger, End and Request decision (it
 * already waits for a person; a gate before it would share its run, step and index, so a late gate answer could answer it)
 */
export function isGated(kind: NodeKind): boolean {
  return !kind.startsWith('trigger.') && kind !== 'logic.end' && kind !== 'decide.request'
}

/** The gate before step `nodeId` (`label`: its kind's name, NODE_DEFS[kind].label) */
export function gateWait(nodeId: string, label: string): Extract<WaitCondition, { kind: 'decision' }> {
  return { kind: 'decision', gate: true, question: `Run step ${nodeId} (${label})?`, options: GATE_OPTIONS.map((o) => ({ ...o })) }
}

export function isGateWait(wait: WaitCondition | undefined): boolean {
  return wait?.kind === 'decision' && wait.gate === true
}
