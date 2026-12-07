// Run workflow (PROTOCOL.md "Run workflow"): what the step sends as the run's inputs, and the target as a reference
// check sees it. Pure: the server's handler and the validator use it.
import type { WorkflowInput, WorkflowNode, WorkflowRefTarget } from '../model/workflows.ts'
import { isObject, isTriggerKind, triggerNeedsWorktree } from './registry.ts'

/** A plain decimal (as the Run form's: Number() would also take 0x10, Infinity) */
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

/**
 * The target's inputs from the step's `inputs` (key → template text, or a number / yes-no literal): text is rendered,
 * then read by the input's type (number, true/false, an enum option trimmed). Empty and absent values are left out (a yes/no input becomes false)
 * (the engine's checkRunInputs then says when a required one is missing); keys the target doesn't declare are ignored.
 * Throws an Error naming the input's label when a value can't be its type.
 */
export function childInputs(defs: readonly WorkflowInput[], given: unknown, render: (text: string) => string): Record<string, unknown> {
  const raw = isObject(given) ? given : {}
  const out: Record<string, unknown> = {}
  for (const d of defs) {
    const v = raw[d.key]
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      if (typeof v === d.type) out[d.key] = v
      else if (d.type === 'string' && typeof v === 'number') out[d.key] = String(v)
      else throw new Error(`${d.label}: ${String(v)} isn't ${d.type === 'boolean' ? 'true or false' : d.type === 'number' ? 'a number' : d.type === 'enum' ? 'one of the options' : 'text'}`)
      continue
    }
    if (typeof v !== 'string') {
      // A checkbox has no "not given" (the Run by hand form sends false)
      if (d.type === 'boolean') out[d.key] = false
      continue
    }
    const text = render(v)
    const t = text.trim()
    if (t === '') {
      if (d.type === 'boolean') out[d.key] = false
      continue
    }
    if (d.type === 'string') out[d.key] = text
    else if (d.type === 'enum') out[d.key] = t
    else if (d.type === 'number') {
      if (!PLAIN_NUMBER.test(t)) throw new Error(`${d.label}: "${t}" isn't a number`)
      out[d.key] = Number(t)
    } else {
      const yes = t.toLowerCase()
      if (yes !== 'true' && yes !== 'false') throw new Error(`${d.label}: "${t}" isn't true or false`)
      out[d.key] = yes === 'true'
    }
  }
  return out
}

/** A workflow as a Run workflow reference check sees it */
export function runWorkflowTargetOf(w: { id: string; name: string; inputs: WorkflowInput[]; nodes: readonly Pick<WorkflowNode, 'kind' | 'config'>[] }): WorkflowRefTarget {
  const trigger = w.nodes.find((n) => isTriggerKind(n.kind))
  return { id: w.id, name: w.name, trigger: trigger ? trigger.kind : null, needsWorktree: trigger ? triggerNeedsWorktree(trigger) : true, inputs: w.inputs }
}
