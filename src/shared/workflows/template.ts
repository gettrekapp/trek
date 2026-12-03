// {{ path }} templates in workflow text fields: prompts, commands, notes. Paths only, no expressions.
import type { PropertyType } from '../model/workflows.ts'
import { typeAt, valueAt } from './properties.ts'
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
    const r = typeAt(scope, h.path)
    if (r.missingAt !== undefined) problems.push({ message: `unknown property ${h.path.slice(0, r.missingAt + 1).join('.')}`, at: h.at })
    else if (r.type!.kind === 'object') problems.push({ message: `{{ ${h.raw} }} is an object: name one of its fields`, at: h.at })
  }
  if (unclosedAt !== undefined) problems.push({ message: '"{{" is not closed', at: unclosedAt })
  return problems
}

/** POSIX single-quote quoting, for filling values into a shell command */
export function shellQuote(value: string): string {
  return `'` + value.replaceAll("'", `'\\''`) + `'`
}

/** The text with each hole filled; throws when a hole's value is empty (null) in this run. `quote`
 * is applied to each filled value (the Shell node passes `shellQuote`). */
export function renderTemplate(text: string, values: Record<string, unknown>, options?: { quote?: (value: string) => string }): string {
  return text.replace(HOLE, (_m, inner: string) => {
    const raw = inner.trim()
    if (!PATH.test(raw)) throw new Error(`{{ ${raw} }} must be a property path like ticket.id`)
    const v = valueAt(values, raw.split('.'))
    if (v === null || v === undefined) throw new Error(`{{ ${raw} }} is empty in this run`)
    const scalar = (x: unknown): x is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof x)
    let out: string
    if (Array.isArray(v)) {
      if (!v.every(scalar)) throw new Error(`{{ ${raw} }} is a list of objects`)
      out = v.join(', ')
    } else if (scalar(v)) out = String(v)
    else throw new Error(`{{ ${raw} }} is an object: name one of its fields`)
    return options?.quote ? options.quote(out) : out
  })
}
