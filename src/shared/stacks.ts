// A dev stack's state and URLs, from its stack.status: the stack panel's and the server's stack tools'.
import type { StackStatus } from './types'

export type StackState = 'starting' | 'running' | 'stopping' | 'stopped'

export function stackState(status: StackStatus): StackState {
  if (status.stopping) return 'stopping'
  if (status.containers > 0) return 'running'
  return status.upRunning ? 'starting' : 'stopped'
}

export const STACK_STATE_LABELS: Record<StackState, string> = {
  starting: 'Starting…',
  running: 'Running',
  stopping: 'Stopping…',
  stopped: 'Stopped'
}

// Compose colors service prefixes even without a TTY in some versions.
export const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

/** The stack's links, each with the port it needs (port forwarding forwards that one) */
export function stackUrls(status: StackStatus): { label: string; url: string; port: number }[] {
  const { slug, port } = status
  if (!slug || !port) return []
  return [
    { label: 'App', url: `http://${slug}.localhost:${port}`, port },
    { label: 'API', url: `http://localhost:${port + 1}`, port: port + 1 },
    ...(status.hasAdmin ? [{ label: 'Admin', url: `http://${slug}.localhost:${port + 5}`, port: port + 5 }] : [])
  ]
}

/** The most a project's maxRunningStacks may be */
export const MAX_STACK_LIMIT = 50

/** `stack.usage`: the project's worktrees whose stack is starting or running, and its maxRunningStacks (null: no limit) */
export interface StackUsage {
  running: number
  max: number | null
}

/** Whether one more stack may start: under the limit, or no limit */
export const stackSlotFree = (u: StackUsage): boolean => u.max === null || u.running < u.max

/** "3 of 3 running", or "1 running" without a limit */
export const stackUsageText = (u: StackUsage): string => (u.max === null ? `${u.running} running` : `${u.running} of ${u.max} running`)
