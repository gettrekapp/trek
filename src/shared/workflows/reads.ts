// Workflows W5: which of a step's expressions read its ticket or PR beyond the local fields (so the
// engine reads them just before the step), and a PR provider's view as a run reads it. Pure.
import type { WorkflowNode } from '../model/workflows.ts'
import type { PrView } from '../prWatch.ts'
import { parseExpr, type Expr } from './expr.ts'
import { remoteRoot } from './properties.ts'
import { NODE_DEFS, isNodeKind } from './registry.ts'
import { templatePaths } from './template.ts'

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

/** Whether the node reads its ticket / PR beyond their local fields; a text that does not parse reads nothing (the checker reports it) */
export function remoteReads(node: Pick<WorkflowNode, 'kind' | 'config'>): { ticket: boolean; pr: boolean } {
  const out = { ticket: false, pr: false }
  if (!isNodeKind(node.kind)) return out
  const paths: string[][] = []
  for (const f of NODE_DEFS[node.kind].expressions(node.config)) {
    if (f.kind === 'expr') {
      try {
        paths.push(...exprPaths(parseExpr(f.text)))
      } catch {
        // reported by validateWorkflow
      }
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

/** A PR provider's view (the watcher's PrView) as `pr.*` reads it */
export function prRemote(view: PrView): Record<string, unknown> {
  return {
    number: view.number,
    state: view.state.toLowerCase(),
    mergeable: view.mergeable.toLowerCase(),
    checks: view.checks,
    failedChecks: [...view.failed],
    review: view.review ?? 'none'
  }
}
