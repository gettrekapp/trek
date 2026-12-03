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

const scalar = (x: unknown): x is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof x)

/** One hole's value as text; throws when it is empty in this run, an object, or a list of objects */
function holeText(inner: string, values: Record<string, unknown>): string {
  const raw = inner.trim()
  if (!PATH.test(raw)) throw new Error(`{{ ${raw} }} must be a property path like ticket.id`)
  const v = valueAt(values, raw.split('.'))
  if (v === null || v === undefined) throw new Error(`{{ ${raw} }} is empty in this run`)
  if (Array.isArray(v)) {
    if (!v.every(scalar)) throw new Error(`{{ ${raw} }} is a list of objects`)
    return v.join(', ')
  }
  if (scalar(v)) return String(v)
  throw new Error(`{{ ${raw} }} is an object: name one of its fields`)
}

/** The text with each hole filled; throws when a hole's value is empty (null) in this run. */
export function renderTemplate(text: string, values: Record<string, unknown>): string {
  return text.replace(HOLE, (_m, inner: string) => holeText(inner, values))
}

type QuoteState = 'outside' | 'single' | 'double'

/** Each hole in a shell command with the quoting it sits in (sh rules: backslash escapes outside and inside "…", not inside '…') */
function shellHoles(text: string): { at: number; end: number; inner: string; state: QuoteState }[] {
  const out: { at: number; end: number; inner: string; state: QuoteState }[] = []
  let state: QuoteState = 'outside'
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '{' && text[i + 1] === '{') {
      const m = /^\{\{([^}]*)\}\}/.exec(text.slice(i))
      if (m) {
        out.push({ at: i, end: i + m[0].length, inner: m[1], state })
        i += m[0].length
        continue
      }
    }
    if (state === 'single') { if (c === "'") state = 'outside' }
    else if (c === '\\') i++
    else if (state === 'double') { if (c === '"') state = 'outside' }
    else if (c === "'") state = 'single'
    else if (c === '"') state = 'double'
    i++
  }
  return out
}

const singleQuoted = (inner: string): string => `{{ ${inner.trim()} }} is inside '…' quotes: remove them, values are passed safely as they are`

/** checkTemplate, plus a hole inside '…' quotes (a shell command passes values through its environment) */
export function checkShellTemplate(text: string, scope: PropertyType): ExprProblem[] {
  const problems = checkTemplate(text, scope)
  for (const h of shellHoles(text)) if (h.state === 'single') problems.push({ message: singleQuoted(h.inner), at: h.at })
  return problems.sort((a, b) => a.at - b.at)
}

/**
 * A shell command's template: values never enter the command text. Hole i becomes the environment
 * variable TREK_WF_i, read as "${TREK_WF_i}" (bare) or ${TREK_WF_i} (already inside "…"); a hole inside '…' throws.
 */
export function renderShellCommand(text: string, values: Record<string, unknown>): { command: string; env: Record<string, string> } {
  const env: Record<string, string> = {}
  let command = ''
  let last = 0
  shellHoles(text).forEach((h, i) => {
    if (h.state === 'single') throw new Error(singleQuoted(h.inner))
    const name = `TREK_WF_${i + 1}`
    env[name] = holeText(h.inner, values)
    command += text.slice(last, h.at) + (h.state === 'double' ? `\${${name}}` : `"\${${name}}"`)
    last = h.end
  })
  return { command: command + text.slice(last), env }
}
