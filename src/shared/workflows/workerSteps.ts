// Worker servers 2c-1: what a workflow step on a worker worktree shows.
// Pure: the engine, MCP, the desktop run graph and the phone import it.
import type { StepServer } from '../model/workflows.ts'

/** '' on home; "on mac-mini"; "mac-mini offline" while the step waits on a worker that is down */
export function stepServerText(step: { server?: StepServer; offline?: true }): string {
  if (!step.server) return ''
  return step.offline ? `${step.server.name} offline` : `on ${step.server.name}`
}
