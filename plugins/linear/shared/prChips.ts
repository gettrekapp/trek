// The worktree header's ticket PR chips: which of a Linear issue's attached pull requests get one,
// and their labels. Pure (the chips and the tests import it).
import type { TicketPullRequest } from '../../../src/shared/plugins/server.ts'

/** A GitHub pull request link (host case-insensitive, optional www and trailing path/query/hash) */
const GITHUB_PR = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#].*)?$/i

/** One chip: the PR and its label (`#12`, or `repo#12` when the issue's PRs span repositories; '' for a link that isn't GitHub's) */
export interface TicketPrChip extends TicketPullRequest {
  label: string
}

const partsOf = (url: string): { repo: string; key: string; number: string } | null => {
  const m = GITHUB_PR.exec(url.trim())
  return m ? { repo: m[2], key: `${m[1]}/${m[2]}`.toLowerCase(), number: m[3] } : null
}

/** Two links to one pull request: the same GitHub owner, repository (case ignored) and number, or the same text. */
export function samePullRequest(a: string, b: string): boolean {
  const pa = partsOf(a)
  const pb = partsOf(b)
  return pa && pb ? pa.key === pb.key && pa.number === pb.number : a.trim() === b.trim()
}

/**
 * The issue's pull requests that get a chip, in the issue's order (newest first): every one but the branch's
 * linked pull request, which has its own PR chip.
 */
export function ticketPrChips(pullRequests: readonly TicketPullRequest[], linked: string | undefined): TicketPrChip[] {
  // The linked PR counts: beside its own "PR #12" chip, a "#7" from another repository would read as the same one's
  const repos = new Set([...pullRequests.map((p) => p.url), ...(linked ? [linked] : [])].map((url) => partsOf(url)?.key ?? url))
  return pullRequests
    .filter((p) => !(linked && samePullRequest(p.url, linked)))
    .map((p) => {
      const parts = partsOf(p.url)
      const label = parts ? `${repos.size > 1 ? parts.repo : ''}#${parts.number}` : ''
      return { ...p, label }
    })
}
