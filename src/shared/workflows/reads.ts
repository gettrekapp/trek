// Workflows W5: which of a step's expressions read its ticket or PR beyond the local fields (so the
// engine reads them just before the step), and a PR provider's view as a run reads it. Pure.
import { MAX_TICKET_DESCRIPTION, MAX_TICKET_PRS, TICKET_PR_STATES, TICKET_PRIORITIES, TICKET_STATUS_KINDS, type PrChecks, type PrMergeable, type PrReview, type PrState, type TicketDetails, type TicketPullRequest, type WorkflowNode } from '../model/workflows.ts'
import type { PrView } from '../prWatch.ts'
import { parseExpr, type Expr } from './expr.ts'
import { remoteRoot } from './properties.ts'
import { NODE_DEFS, isNodeKind } from './registry.ts'
import { shellTemplatePaths, templatePaths } from './template.ts'

const isNullLit = (e: Expr): boolean => e.t === 'lit' && e.value === null
const isBareRoot = (e: Expr): boolean => e.t === 'path' && e.path.length === 1 && (e.path[0] === 'ticket' || e.path[0] === 'pr')

/** The paths an expression reads from the run's data, in order; a bare ticket or pr compared with null is a presence check, known without a read */
function readPaths(e: Expr): string[][] {
  if (e.t === 'cmp' && (e.op === '==' || e.op === '!=') && ((isBareRoot(e.l) && isNullLit(e.r)) || (isNullLit(e.l) && isBareRoot(e.r)))) return []
  switch (e.t) {
    case 'path':
      return [e.path]
    case 'lit':
      return []
    case 'list':
      return e.items.flatMap(readPaths)
    case 'not':
      return readPaths(e.e)
    case 'and':
    case 'or':
    case 'cmp':
      return [...readPaths(e.l), ...readPaths(e.r)]
  }
}

/** Every path the node's expressions, templates, shell templates and (Decide) state read; a text that doesn't parse reads nothing */
function nodePaths(node: Pick<WorkflowNode, 'kind' | 'config'>): string[][] {
  if (!isNodeKind(node.kind)) return []
  const paths: string[][] = []
  for (const f of NODE_DEFS[node.kind].expressions(node.config)) {
    if (f.kind === 'expr') {
      try {
        paths.push(...readPaths(parseExpr(f.text)))
      } catch {
        // reported by validateWorkflow
      }
    } else if (f.kind === 'shell') {
      paths.push(...shellTemplatePaths(f.text))
    } else {
      paths.push(...templatePaths(f.text))
    }
  }
  if (node.kind === 'decide.ask' && Array.isArray(node.config.state)) {
    for (const s of node.config.state) if (typeof s === 'string' && s.trim() !== '') paths.push(s.trim().split('.'))
  }
  return paths
}

/** Whether the node reads its ticket / PR beyond their local fields; a text that does not parse reads nothing (the checker reports it) */
export function remoteReads(node: Pick<WorkflowNode, 'kind' | 'config'>): { ticket: boolean; pr: boolean } {
  const out = { ticket: false, pr: false }
  for (const p of nodePaths(node)) {
    const root = remoteRoot(p)
    if (root) out[root] = true
  }
  return out
}

/** W8: the steps whose findings the workflow uses: named in a Work through findings' from, or read as steps.<id>.findings */
export function findingsReaders(nodes: readonly Pick<WorkflowNode, 'kind' | 'config'>[]): Set<string> {
  const used = new Set<string>()
  for (const n of nodes) {
    if (n.kind === 'action.workFindings' && Array.isArray(n.config.from)) for (const id of n.config.from) if (typeof id === 'string') used.add(id)
    for (const p of nodePaths(n)) if (p.length >= 3 && p[0] === 'steps' && p[2] === 'findings') used.add(p[1])
  }
  return used
}

/** `pr.*` beyond the local fields, as a run reads it (Workflows W5) */
export interface PrRemote {
  number: number
  state: PrState
  mergeable: PrMergeable
  checks: PrChecks
  failedChecks: string[]
  review: PrReview
}

/** A PR provider's view (the watcher's PrView) as `pr.*` reads it; throws a plain Error when the view is malformed */
export function prRemote(view: PrView): PrRemote {
  const v = view as Partial<Record<keyof PrView, unknown>> | null
  if (!v || typeof v.number !== 'number' || typeof v.state !== 'string' || typeof v.mergeable !== 'string' || typeof v.checks !== 'string' || !Array.isArray(v.failed)) {
    throw new Error("the provider's answer is malformed")
  }
  return {
    number: view.number,
    state: view.state.toLowerCase() as PrState,
    mergeable: view.mergeable.toLowerCase() as PrMergeable,
    checks: view.checks,
    failedChecks: [...view.failed],
    review: view.review ?? 'none'
  }
}

/** Read ticket: a ticket as a run reads it: the plugin's details with the new fields always there */
export type TicketRead = Omit<TicketDetails, 'url' | 'branchName' | 'pullRequests'> & {
  url: string
  branchName: string
  pullRequests: TicketPullRequest[]
  prCount: number
  /** pickPr of pullRequests */
  pr: string | null
}

/** Read ticket: the newest open PR (the list is newest first); none open → the newest; none → null */
export function pickPr(prs: readonly TicketPullRequest[]): string | null {
  return (prs.find((p) => p.state === 'open') ?? prs[0])?.url ?? null
}

/**
 * Read ticket: the full read from a plugin's details. `fallbackUrl`: the provider's link form (ticketView), used when the
 * plugin gives no link. A plugin's malformed new fields fall back (never throw): bad PR entries are dropped, an unknown
 * state is 'unknown', a URL kept once (its first, newest, entry).
 */
export function ticketRead(details: TicketDetails, fallbackUrl: string | null): TicketRead {
  const raw = details as unknown as Record<string, unknown>
  const seen = new Set<string>()
  const pullRequests: TicketPullRequest[] = []
  for (const p of Array.isArray(raw.pullRequests) ? raw.pullRequests : []) {
    if (p === null || typeof p !== 'object') continue
    const { url, state } = p as Record<string, unknown>
    if (pullRequests.length >= MAX_TICKET_PRS) break
    if (typeof url !== 'string' || url === '' || seen.has(url)) continue
    seen.add(url)
    pullRequests.push({ url, state: (TICKET_PR_STATES as readonly unknown[]).includes(state) ? (state as TicketPullRequest['state']) : 'unknown' })
  }
  const url = typeof raw.url === 'string' && raw.url !== '' ? raw.url : (fallbackUrl ?? '')
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const description = str(raw.description)
  return {
    title: str(raw.title),
    description: description.length > MAX_TICKET_DESCRIPTION ? `${description.slice(0, MAX_TICKET_DESCRIPTION)}…(truncated)` : description,
    status: str(raw.status),
    statusKind: (TICKET_STATUS_KINDS as readonly unknown[]).includes(raw.statusKind) ? details.statusKind : 'backlog',
    assignee: typeof raw.assignee === 'string' ? raw.assignee : null,
    assignedToMe: raw.assignedToMe === true,
    labels: Array.isArray(raw.labels) ? raw.labels.filter((l): l is string => typeof l === 'string') : [],
    priority: (TICKET_PRIORITIES as readonly unknown[]).includes(raw.priority) ? details.priority : 'none',
    url,
    branchName: str(raw.branchName),
    pullRequests,
    prCount: pullRequests.length,
    pr: pickPr(pullRequests)
  }
}
