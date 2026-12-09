// Worker servers 2c-1: what a workflow step on a worker worktree shows, and the steps that can't run there yet (2c-2).
// Pure: the engine, MCP, the desktop run graph and the phone import it.
import type { NodeKind, StepServer } from '../model/workflows.ts'
import { NODE_DEFS } from './registry.ts'

/** '' on home; "on mac-mini"; "mac-mini offline" while the step waits on a worker that is down */
export function stepServerText(step: { server?: StepServer; offline?: true }): string {
  if (!step.server) return ''
  return step.offline ? `${step.server.name} offline` : `on ${step.server.name}`
}

/** Shell, Decide agent, Start/Stop stack, Promote, Return: home only in 2c-1 */
export const WORKER_REFUSED_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'action.shell',
  'decide.ask',
  'action.startStack',
  'action.stopStack',
  'action.promote',
  'action.returnFromPrimary'
])

export function workerRefusal(kind: NodeKind, workerName: string): string {
  return `${NODE_DEFS[kind].label} isn't available on worker servers yet (${workerName})`
}
