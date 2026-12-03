// {{ path }} templates in workflow text fields: prompts, commands, notes. Paths only, no expressions.
import type { PropertyType } from '../model/workflows.ts'
import { fieldOf } from './properties.ts'
import type { ExprProblem } from './expr.ts'

const HOLE = /\{\{([^}]*)\}\}/g
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

interface Hole { raw: string; path: string[] | null; at: number }

function holes(text: string): { holes: Hole[]; unclosedAt?: number } {
  const out: Hole[] = []
  let last = 0
  for (const m of text.matchAll(HOLE)) {
    const inner = m[1].trim()
    out.push({ raw: inner, path: PATH.test(inner) ? inner.split('.') : null, at: m.index })
    last = m.index + m[0].length
  }
  const open = text.indexOf('{{', last)
  return open >= 0 ? { holes: out, unclosedAt: open } : { holes: out }
}

export function templatePaths(text: string): string[][] {
  return holes(text).holes.flatMap((h) => (h.path ? [h.path] : []))
}

export function checkTemplate(text: string, scope: PropertyType): ExprProblem[] {
  const { holes: found, unclosedAt } = holes(text)
  const problems: ExprProblem[] = []
  for (const h of found) {
    if (!h.path) { problems.push({ message: `{{ ${h.raw} }} must be a property path like ticket.id`, at: h.at }); continue }
    let t: PropertyType | undefined = scope
    let missingAt = -1
    for (let i = 0; i < h.path.length; i++) {
      const next: PropertyType | undefined = t && fieldOf(t, h.path[i])
      if (!next) { missingAt = i; break }
      t = next
    }
    if (missingAt >= 0) problems.push({ message: `unknown property ${h.path.slice(0, missingAt + 1).join('.')}`, at: h.at })
    else if (t!.kind === 'object') problems.push({ message: `{{ ${h.raw} }} is an object: name one of its fields`, at: h.at })
  }
  if (unclosedAt !== undefined) problems.push({ message: '"{{" is not closed', at: unclosedAt })
  return problems
}

/** The text with each hole filled; throws when a hole's value is empty (null) in this run */
export function renderTemplate(text: string, values: Record<string, unknown>): string {
  return text.replace(HOLE, (_m, inner: string) => {
    const path = inner.trim()
    let v: unknown = values
    for (const name of path.split('.')) {
      v = v !== null && typeof v === 'object' && Object.hasOwn(v, name) ? (v as Record<string, unknown>)[name] : null
    }
    if (v === null || v === undefined) throw new Error(`{{ ${path} }} is empty in this run`)
    return Array.isArray(v) ? v.join(', ') : String(v)
  })
}
