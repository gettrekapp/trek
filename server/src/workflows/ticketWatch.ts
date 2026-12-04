// Workflows W3c: the ticket watch (PROTOCOL.md, "Ticket trigger"). For each project with an enabled
// ticket-triggered workflow it reads the statuses of the tickets linked to the project's worktrees
// through the ticket providers' writers (their optional statusesOf), compares them with what it saw
// last (in memory only) and tells the trigger router of each change. Core keeps the state; a plugin
// only reads. A first sight is a baseline; a rename (same status id) is no change; a ticket the
// provider leaves out, or no longer linked, is forgotten (its next sight is a baseline again).
import type { Project, Repository } from '../../../src/shared/model/types'
import type { TicketStatusOf } from '../../../src/shared/plugins/server.ts'

/** A worktree that links a ticket: on disk, with its branch checked out */
export interface TicketLink {
  repoId: string
  worktreeId: string
  branch: string
}

/** A ticket's status change between two reads */
export interface TicketChange {
  ticketId: string
  from: string
  to: string
}

/** The ticket linked to `branch` in the repository; none for no entry, no ticket or an empty one */
export function branchTicket(repo: Pick<Repository, 'branchData'>, branch: string): string | undefined {
  const data = Object.hasOwn(repo.branchData, branch) ? repo.branchData[branch] : undefined
  return typeof data?.ticket === 'string' && data.ticket !== '' ? data.ticket : undefined
}

/**
 * Every ticket linked in the project, with the worktrees that link it: for each repository, each
 * worktree on disk with a branch checked out whose branch data has a ticket. A ticket linked in two
 * repositories (or on two branches) lists both. Branch data of a branch no worktree has is left out.
 */
export function linkedTickets(project: Pick<Project, 'repositories'>): Map<string, TicketLink[]> {
  const out = new Map<string, TicketLink[]>()
  for (const repo of project.repositories) {
    for (const w of repo.worktrees) {
      if (w.missing || !w.branch) continue
      const ticket = branchTicket(repo, w.branch)
      if (ticket === undefined) continue
      const links = out.get(ticket)
      const link = { repoId: repo.id, worktreeId: w.id, branch: w.branch }
      if (links) links.push(link)
      else out.set(ticket, [link])
    }
  }
  return out
}

/** One ticket of a provider's answer; none when it isn't one (no status name) */
function statusOf(value: unknown): TicketStatusOf | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { status, statusId } = value as { status?: unknown; statusId?: unknown }
  if (typeof status !== 'string' || status === '') return undefined
  return typeof statusId === 'string' && statusId !== '' ? { status, statusId } : { status }
}

/**
 * Compares a provider's answer for the `asked` tickets with what was seen before (spec §3, steps 4-5):
 * a ticket not seen before is remembered (a baseline, no change); the same status id under another
 * name is a rename (remembered, no change); another status is remembered and is a change; a ticket the
 * answer leaves out (or gives no status name for) is forgotten. The new `seen` holds only the asked
 * tickets the answer has: anything else the old one had is forgotten. The old map is not changed.
 */
export function diffStatuses(
  seen: ReadonlyMap<string, TicketStatusOf>,
  answer: Record<string, TicketStatusOf>,
  asked: readonly string[]
): { seen: Map<string, TicketStatusOf>; changes: TicketChange[] } {
  const given: Record<string, unknown> = typeof answer === 'object' && answer !== null ? answer : {}
  const next = new Map<string, TicketStatusOf>()
  const changes: TicketChange[] = []
  for (const ticketId of new Set(asked)) {
    const now = Object.hasOwn(given, ticketId) ? statusOf(given[ticketId]) : undefined
    if (!now) continue
    next.set(ticketId, now)
    const before = seen.get(ticketId)
    if (!before || before.status === now.status) continue
    // A rename: the provider says it is the same status
    if (before.statusId !== undefined && before.statusId === now.statusId) continue
    changes.push({ ticketId, from: before.status, to: now.status })
  }
  return { seen: next, changes }
}
