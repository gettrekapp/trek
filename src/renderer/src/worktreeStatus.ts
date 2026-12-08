// The status a worktree's sessions add up to, for its sidebar dot and tab badges. Pure: node --test imports it.
import type { TerminalStatus } from '../../shared/types'
import { shownStatus } from './v2/workers.ts'

/** Highest-priority status across a worktree's terminals, for tab badges. */
export function worktreeStatus(
  terminals: Readonly<Record<string, { status: TerminalStatus; workerOffline?: string } | undefined>>,
  order: string[] | undefined
): TerminalStatus | null {
  if (!order || order.length === 0) return null
  // An offline worker's session counts as idle: not running here now (worker servers).
  const statuses = order.map((id) => shownStatus(terminals[id])).filter(Boolean) as TerminalStatus[]
  // Completed terminals are acknowledged — they never pull the aggregate.
  const active: TerminalStatus[] = statuses.filter((s) => s !== 'complete')
  for (const s of ['attention', 'working', 'done', 'exited'] as TerminalStatus[]) {
    if (active.includes(s)) return s
  }
  if (statuses.length > 0 && statuses.every((s) => s === 'complete')) return 'complete'
  return null
}
