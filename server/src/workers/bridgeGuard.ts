// Worker servers 2a, home's side: whether a tool call an agent on a worker sent over the bridge may
// run on home. Pure; WorkerHub runs the call when this answers null.
import type { OwnershipIndex } from './overlay.ts'

const MACHINE_LOCAL = new Set(['get_stack', 'start_stack', 'stop_stack', 'read_stack_log'])

/** Tools that act on the server's own machine (its simulators, its dev stacks): phase 3 on workers. */
export function isMachineLocalTool(tool: string): boolean {
  return MACHINE_LOCAL.has(tool) || tool.startsWith('sim_')
}

export interface BridgeProblem {
  code: 'BAD_REQUEST' | 'FORBIDDEN'
  message: string
  reason?: 'worker'
}

export function bridgedCallProblem(input: { tool: string; args: Record<string, unknown>; workerId: string; index: OwnershipIndex | undefined }): BridgeProblem | null {
  const { tool, args, workerId, index } = input
  if (isMachineLocalTool(tool)) return { code: 'BAD_REQUEST', message: `${tool} is not available on worker servers yet`, reason: 'worker' }
  const t = args.terminalId
  if (t === undefined || t === null || t === '') return null
  if (typeof t !== 'string') return { code: 'BAD_REQUEST', message: 'terminalId must be a string' }
  if (index?.sessions.get(t) !== workerId) return { code: 'FORBIDDEN', message: 'terminalId is not a session on this worker server' }
  return null
}
