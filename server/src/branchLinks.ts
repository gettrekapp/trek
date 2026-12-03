// What a branch's ticket and pull request boxes store for what someone typed, through the
// project's plugins: shared by the MCP tools (set_worktree_ticket, set_worktree_pull_request) and
// workflows (Set ticket, Link pull request).
import type { Repository } from '../../src/shared/model/types'
import { resolvePrInput, type PrProvider } from '../../src/shared/plugins/pullRequests.ts'
import type { ParsedTicketInput, TicketProvider } from '../../src/shared/plugins/tickets.ts'
import { parseTicketWith } from '../../src/shared/tickets.ts'
import { codedError } from './errors.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)

/** A pull request link or number → the canonical link to store, through the project's PR providers. BAD_REQUEST when none reads it. */
export function pullRequestUrl(input: string, repo: Repository, providers: readonly PrProvider[]): string {
  const linked = Object.values(repo.branchData).flatMap((d) => (d.pr ? [d.pr] : []))
  const resolved = resolvePrInput(providers, input, linked)
  if (!resolved.ok) throw bad(resolved.problem)
  return resolved.pr.url
}

/** A ticket id or link → what its provider reads (the id to store, and settings a link carries). BAD_REQUEST when none reads it. */
export function parseTicketInput(providers: readonly TicketProvider[], input: string): ParsedTicketInput & { providerId: string } {
  const parsed = parseTicketWith(providers, input)
  if (parsed) return parsed
  const takes = providers.length > 0 ? `Use ${providers.map((p) => p.hint).join(', or ')}.` : 'No ticket tracker is on in this project.'
  throw bad(`Unrecognised ticket "${input}". ${takes}`)
}
