// Workflows W5: which of a step's expressions read its ticket or PR beyond the local fields (so the
// engine reads them just before the step), and a PR provider's view as a run reads it. Pure.
import type { PrChecks, PrMergeable, PrReview, PrState, WorkflowNode } from '../model/workflows.ts'
import type { PrView } from '../prWatch.ts'
import { parseExpr, type Expr } from './expr.ts'
import { remoteRoot } from './properties.ts'
import { NODE_DEFS, isNodeKind } from './registry.ts'
import { shellTemplatePaths, templatePaths } from './template.ts'

/** Every path an expression reads, in order */
export function exprPaths(e: Expr): string[][] {
  switch (e.t) {
    case 'path':
      return [e.path]
    case 'lit':
      return []
    case 'list':
      return e.items.flatMap(exprPaths)
    case 'not':
      return exprPaths(e.e)
    case 'and':
    case 'or':
    case 'cmp':
      return [...exprPaths(e.l), ...exprPaths(e.r)]
  }
}

const isNullLit = (e: Expr): boolean => e.t === 'lit' && e.value === null
const isBareRoot = (e: Expr): boolean => e.t === 'path' && e.path.length === 1 && (e.path[0] === 'ticket' || e.path[0] === 'pr')

/** The paths an expression reads from the run's data: exprPaths, but a bare ticket or pr compared with null is a presence check, known without a read */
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

/** Whether the node reads its ticket / PR beyond their local fields; a text that does not parse reads nothing (the checker reports it) */
export function remoteReads(node: Pick<WorkflowNode, 'kind' | 'config'>): { ticket: boolean; pr: boolean } {
  const out = { ticket: false, pr: false }
  if (!isNodeKind(node.kind)) return out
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
  for (const p of paths) {
    const root = remoteRoot(p)
    if (root) out[root] = true
  }
  return out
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
