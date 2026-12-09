// Worker servers 2a, home's side: whether a tool call an agent on a worker sent over the bridge may
// run on home. Pure; WorkerHub runs the call when this answers null.
import type { OwnershipIndex } from './overlay.ts'

const MACHINE_LOCAL = new Set(['get_stack', 'start_stack', 'stop_stack', 'read_stack_log'])

/** Tools that act on the server's own machine (its simulators, its dev stacks): phase 3 on workers. */
export function isMachineLocalTool(tool: string): boolean {
  return MACHINE_LOCAL.has(tool) || tool.startsWith('sim_')
}

/**
 * Tools whose `terminalId` is the session they act on (TERMINAL_PARAM in mcp/tools.ts: "Session
 * terminalId from list_worktrees"), not the caller's own $TREK_TERMINAL_ID. A worker's agents may act
 * on home's sessions as home's own agents do (user decision, 2026-12-09), so these pass the guard:
 * home resolves the target in its saved project (a worker's session answers NOT_FOUND until 2b).
 * None of them takes attribution from it (each runs its command as the unattributed MCP actor), so
 * a worker's agent can't be credited as a home session through one. Every other tool's terminalId
 * (and every plugin tool's) is the caller: identity checked below. wait_for_sessions' targets are
 * `terminalIds`, which the guard never reads. workerBridgeGuard.test.mjs checks this set against the
 * tool definitions.
 */
export const TARGET_TOOLS: ReadonlySet<string> = new Set([
  'focus_session',
  'send_prompt',
  'enqueue_prompt',
  'remove_queued_prompt',
  'send_keys',
  'read_terminal',
  'close_session',
  'rename_session',
  'mark_session_complete',
  'restart_session'
])

export interface BridgeProblem {
  code: 'BAD_REQUEST' | 'FORBIDDEN'
  message: string
}

/**
 * The caller-identity check (a tool's terminalId names the calling session): only one of this
 * worker's sessions, never one of home's, never one two workers report. Target tools skip it.
 * `index`: the project's ownership index (only rows the overlay shows; a session id two workers
 * report is in it for neither). `isHomeSession`: whether home's saved project has a session with
 * that id, refused whatever the index says.
 */
export function bridgedCallProblem(input: {
  tool: string
  args: Record<string, unknown>
  workerId: string
  index: OwnershipIndex | undefined
  isHomeSession: (sessionId: string) => boolean
}): BridgeProblem | null {
  const { tool, args, workerId, index, isHomeSession } = input
  if (isMachineLocalTool(tool)) return { code: 'BAD_REQUEST', message: `${tool} is not available on worker servers yet` }
  if (TARGET_TOOLS.has(tool)) return null
  const t = args.terminalId
  if (t === undefined || t === null || t === '') return null
  if (typeof t !== 'string') return { code: 'BAD_REQUEST', message: 'terminalId must be a string' }
  if (isHomeSession(t)) return { code: 'FORBIDDEN', message: "terminalId is one of the home server's own sessions, not this worker's" }
  if (index?.sessions.get(t) !== workerId) return { code: 'FORBIDDEN', message: 'terminalId is not a session on this worker server (or home has not seen it yet)' }
  return null
}
