// src/renderer/src/workflowScope.ts
// What the inspector's expression fields know: the properties a step can read (autocomplete), a
// field's problems and where they are, and the sessions a Send prompt can talk to. Pure.
import type { PropertyType, Workflow } from '../../shared/model/workflows.ts'
import { checkExpr } from '../../shared/workflows/expr.ts'
import { T, baseScope, remoteRoot, typeLabel } from '../../shared/workflows/properties.ts'
import { NODE_DEFS, isNodeKind, triggerNeedsWorktree } from '../../shared/workflows/registry.ts'
import { checkShellTemplate, checkTemplate } from '../../shared/workflows/template.ts'
import { scopeAt } from '../../shared/workflows/validate.ts'

type Draft = Pick<Workflow, 'inputs' | 'nodes' | 'edges'>

/** An If condition, a text with {{ }} holes, or a command (holes become variables) */
export type FieldKind = 'expr' | 'template' | 'shell'

/** What the step can read; for a step the trigger can't reach yet, what every step can (no steps.*) */
export function scopeForStep(draft: Draft, nodeId: string): PropertyType {
  const found = scopeAt(draft, nodeId)
  if (found) return found
  const trigger = draft.nodes.find((n) => isNodeKind(n.kind) && NODE_DEFS[n.kind].group === 'trigger')
  return baseScope({ worktreeRequired: trigger ? triggerNeedsWorktree(trigger) : true, trigger: trigger ?? null, inputs: draft.inputs, steps: {} })
}

/** W5: said under a live field's type in the property lists */
export const LIVE_FIELD = 'read when this step runs'

export interface ScopePath {
  /** `ticket.id` */
  path: string
  /** Its type, nullable when it or an object on the way may be empty */
  type: PropertyType
  /** `text or empty` */
  label: string
  /** W5: a ticket/PR field beyond the local ones, read live just before the step runs */
  live: boolean
}

/** The leaf properties in scope order (objects are walked, not listed), without each step's `error` and the trigger's `kind` (fixed by the trigger) */
export function scopePaths(scope: PropertyType): ScopePath[] {
  const out: ScopePath[] = []
  const walk = (t: PropertyType, path: string[], via: boolean): void => {
    if (t.kind === 'object') {
      for (const [name, field] of Object.entries(t.fields)) walk(field, [...path, name], via || (path.length > 0 && t.nullable === true))
      return
    }
    if (path[0] === 'steps' && path.length === 3 && path[2] === 'error') return
    if (path.join('.') === 'trigger.kind') return
    const type = via && !t.nullable ? T.nullable(t) : t
    // W5: a ticket/PR field beyond the local ones is read live just before the step runs
    out.push({ path: path.join('.'), type, label: typeLabel(type), live: path.length > 1 && remoteRoot(path) !== null })
  }
  walk(scope, [], false)
  return out
}

export interface Completion {
  /** The text from `from` to `to` is replaced by the picked path */
  from: number
  to: number
  items: ScopePath[]
}

const MAX_ITEMS = 50
const WORD_BEFORE = /[A-Za-z0-9_.]*$/
const WORD_AFTER = /^[A-Za-z0-9_.]*/

/** Inside a quoted text at the end of `before` (an If condition's "…") */
function insideQuotes(before: string): boolean {
  let quote: string | null = null
  for (let i = 0; i < before.length; i++) {
    const c = before[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
  }
  return quote !== null
}

/** The paths to offer at `caret`, and the text they replace; null when there is nothing to offer */
export function completionAt(text: string, caret: number, paths: readonly ScopePath[], kind: FieldKind): Completion | null {
  const before = text.slice(0, caret)
  let from: number
  if (kind === 'expr') {
    if (insideQuotes(before)) return null
    const word = (WORD_BEFORE.exec(before) as RegExpExecArray)[0]
    if (!/^[A-Za-z_]/.test(word)) return null
    from = caret - word.length
    // After a value (an operand, ")" "]" or a quote) with a space: an operator goes here, not a property
    // (after the word operators `contains` and `in` a property is valid)
    const prev = /([A-Za-z0-9_.]+|[)\]"'])\s+$/.exec(before.slice(0, from))
    if (prev && prev[1] !== 'contains' && prev[1] !== 'in') return null
  } else {
    const open = before.lastIndexOf('{{')
    if (open < 0 || before.indexOf('}}', open) >= 0) return null
    const m = /^\s*([A-Za-z0-9_.]*)$/.exec(before.slice(open + 2))
    if (!m) return null
    from = caret - m[1].length
  }
  const to = caret + (WORD_AFTER.exec(text.slice(caret)) as RegExpExecArray)[0].length
  const typed = text.slice(from, caret).toLowerCase()
  const starts = paths.filter((p) => p.path.toLowerCase().startsWith(typed))
  const contains = typed === '' ? [] : paths.filter((p) => !p.path.toLowerCase().startsWith(typed) && p.path.toLowerCase().includes(typed))
  const items = [...starts, ...contains].slice(0, MAX_ITEMS)
  if (items.length === 0) return null
  if (items.length === 1 && items[0].path === text.slice(from, to)) return null
  return { from, to, items }
}

/** The text with `path` in place of the completion's range; a template's hole gets its spaces and is closed */
export function applyCompletion(text: string, c: Completion, path: string, kind: FieldKind): { text: string; caret: number } {
  let insert = path
  if (kind !== 'expr') {
    if (text[c.from - 1] === '{') insert = ` ${insert}`
    let rest = text.slice(c.to)
    if (/^\}(?!\})/.test(rest)) rest = ` }}${rest.slice(1)}`
    else if (rest.startsWith('}}')) rest = ` ${rest}`
    else if (!/^\s*\}\}/.test(rest)) insert = `${insert} }}`
    return { text: text.slice(0, c.from) + insert + rest, caret: c.from + insert.length }
  }
  return { text: text.slice(0, c.from) + insert + text.slice(c.to), caret: c.from + insert.length }
}

export interface FieldProblem {
  message: string
  /** Where in the text */
  at: number
  /** The text from there, at most NEAR_LENGTH characters of its line ("…" when cut) */
  near: string
}

const NEAR_LENGTH = 24

const nearText = (text: string, at: number): string => {
  const line = text.slice(at).split('\n')[0]
  return line.length > NEAR_LENGTH ? `${line.slice(0, NEAR_LENGTH)}…` : line
}

/** The field's type problems against the step's scope; none for empty text (the step's own check says it is empty) */
export function fieldProblems(kind: FieldKind, text: string, scope: PropertyType): FieldProblem[] {
  if (text.trim() === '') return []
  const found = kind === 'expr' ? checkExpr(text, scope, 'boolean') : kind === 'shell' ? checkShellTemplate(text, scope) : checkTemplate(text, scope)
  return found.map((p) => ({ message: p.message, at: p.at, near: nearText(text, p.at) }))
}

/** The kinds whose tab a later step can name, with the label a step of each shows without a title (W6a adds Run quick button, W7a Start agents) */
const SESSION_SOURCE_LABEL: Partial<Record<string, string>> = { 'action.startAgent': 'Start agent', 'action.startAgents': 'Start agents', 'action.quickButton': 'Run quick button' }

/**
 * The Start agent and Run quick button steps, and Start agents steps (W7a), whose session a Send prompt or a Run quick
 * button at `nodeId` can use: those that succeeded on every path in
 */
export function sessionSources(draft: Draft, nodeId: string): { id: string; label: string }[] {
  const scope = scopeAt(draft, nodeId)
  const steps = scope?.kind === 'object' ? scope.fields.steps : undefined
  if (!steps || steps.kind !== 'object') return []
  return draft.nodes
    .filter((n) => SESSION_SOURCE_LABEL[n.kind] !== undefined)
    .filter((n) => {
      const out = steps.fields[n.id]
      // W7a: a Start agents step's tabs are its agents' (a later step picks one with `agent`)
      const session = out?.kind === 'object' ? (n.kind === 'action.startAgents' ? out.fields.agents : out.fields.sessionId) : undefined
      return session !== undefined && !session.nullable
    })
    .map((n) => {
      const title = typeof n.config.title === 'string' ? n.config.title.trim() : ''
      return { id: n.id, label: `${title || SESSION_SOURCE_LABEL[n.kind]} · ${n.id}` }
    })
}

const FINDING_SOURCE_LABEL: Partial<Record<string, string>> = { 'action.startAgent': 'Start agent', 'action.startAgents': 'Start agents' }

/**
 * W7b: the Start agent and Start agents steps whose findings a Work through findings at `nodeId` can work through: those
 * that run before it on every path (in its scope, succeeded or not)
 */
export function findingSources(draft: Draft, nodeId: string): { id: string; label: string }[] {
  const scope = scopeAt(draft, nodeId)
  const steps = scope?.kind === 'object' ? scope.fields.steps : undefined
  if (!steps || steps.kind !== 'object') return []
  return draft.nodes
    .filter((n) => FINDING_SOURCE_LABEL[n.kind] !== undefined && steps.fields[n.id] !== undefined)
    .map((n) => {
      const title = typeof n.config.title === 'string' ? n.config.title.trim() : ''
      return { id: n.id, label: `${title || FINDING_SOURCE_LABEL[n.kind]} · ${n.id}` }
    })
}

const CLOSE_SOURCE_LABEL: Partial<Record<string, string>> = { 'action.startAgent': 'Start agent', 'action.startAgents': 'Start agents', 'action.workFindings': 'Work through findings' }

/** Close sessions: the Start agent, Start agents and Work through findings steps whose sessions a Close sessions at `nodeId` can close: those before it on every path */
export function closeSources(draft: Draft, nodeId: string): { id: string; label: string }[] {
  const scope = scopeAt(draft, nodeId)
  const steps = scope?.kind === 'object' ? scope.fields.steps : undefined
  if (!steps || steps.kind !== 'object') return []
  return draft.nodes
    .filter((n) => CLOSE_SOURCE_LABEL[n.kind] !== undefined && steps.fields[n.id] !== undefined)
    .map((n) => {
      const title = typeof n.config.title === 'string' ? n.config.title.trim() : ''
      return { id: n.id, label: `${title || CLOSE_SOURCE_LABEL[n.kind]} · ${n.id}` }
    })
}
