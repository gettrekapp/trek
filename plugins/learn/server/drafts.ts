// Suggest improvements (learn plugin): checks a suggestion's fields and its draft for its target. Throws
// BAD_REQUEST naming the field. Trek checks a draft again, with its own rules, when Accept applies it.
import { pluginError } from '../../../src/shared/plugins/server.ts'
import { SUGGESTION_LIMITS as L, SUGGESTION_TARGETS, type DraftByTarget, type EditableTarget, type SuggestionEvidence, type SuggestionTarget } from '../shared/suggestions.ts'

const bad = (message: string): Error => pluginError('BAD_REQUEST', message)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const TARGETS = `target must be one of ${SUGGESTION_TARGETS.join(', ')}`

/** A required one-line string, trimmed */
function line(v: unknown, field: string, max: number): string {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > max) throw bad(`${field} is required, at most ${max} characters`)
  if (/[\u0000-\u001f\u007f]/.test(s)) throw bad(`${field} must be one line`)
  return s
}

/** A string, trimmed; '' when absent and not required */
function text(v: unknown, field: string, max: number, required: boolean): string {
  if (v === undefined || v === null) {
    if (required) throw bad(`${field} is required`)
    return ''
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`)
  const s = v.trim()
  if (required && !s) throw bad(`${field} is required`)
  if (s.length > max) throw bad(`${field}: at most ${max} characters`)
  return s
}

export function checkDraft<T extends EditableTarget>(target: T, raw: unknown): DraftByTarget[T] {
  const t = target as SuggestionTarget
  if (t === 'workflow' || !SUGGESTION_TARGETS.includes(t)) throw bad(TARGETS)
  if (!isRecord(raw)) throw bad('draft must be an object')
  if (t === 'quick-button') {
    if (raw.list !== 'worktree' && raw.list !== 'global') throw bad('draft.list must be "worktree" or "global"')
    return { list: raw.list, label: line(raw.label, 'draft.label', L.label), text: text(raw.text, 'draft.text', L.text, true) } as DraftByTarget[T]
  }
  if (t === 'automation') {
    const tz = raw.timezone === undefined || raw.timezone === null || raw.timezone === '' ? undefined : line(raw.timezone, 'draft.timezone', 64)
    return {
      name: line(raw.name, 'draft.name', L.automationName),
      prompt: text(raw.prompt, 'draft.prompt', L.text, true),
      cron: line(raw.cron, 'draft.cron', 100),
      ...(tz ? { timezone: tz } : {})
    } as DraftByTarget[T]
  }
  if (t === 'session-type') {
    const systemPrompt = text(raw.systemPrompt, 'draft.systemPrompt', L.text, false)
    const initialMessage = text(raw.initialMessage, 'draft.initialMessage', L.text, false)
    if (!systemPrompt && !initialMessage) throw bad('draft needs systemPrompt or initialMessage')
    return { name: line(raw.name, 'draft.name', L.sessionTypeName), systemPrompt, ...(initialMessage ? { initialMessage } : {}) } as DraftByTarget[T]
  }
  return { title: line(raw.title, 'draft.title', L.taskTitle), details: text(raw.details, 'draft.details', L.text, false) } as DraftByTarget[T]
}

export interface SuggestionInput {
  target: SuggestionTarget
  title: string
  why: string
  evidence: SuggestionEvidence[]
  /** Checked for its target; a workflow's is its graph, as save_workflow takes it (Trek checks it when saving) */
  draft: unknown
}

export function checkSuggestionInput(raw: Record<string, unknown>): SuggestionInput {
  if (!SUGGESTION_TARGETS.includes(raw.target as SuggestionTarget)) throw bad(TARGETS)
  const target = raw.target as SuggestionTarget
  const list = raw.evidence ?? []
  if (!Array.isArray(list) || list.length > L.evidence) throw bad(`evidence: a list of at most ${L.evidence}`)
  const evidence = list.map((e: unknown, i: number): SuggestionEvidence => {
    if (!isRecord(e)) throw bad(`evidence[${i}] must be an object`)
    return { sessionId: line(e.sessionId, `evidence[${i}].sessionId`, 200), title: line(e.title, `evidence[${i}].title`, 200), excerpt: text(e.excerpt, `evidence[${i}].excerpt`, L.excerpt, true) }
  })
  let draft: unknown
  if (target === 'workflow') {
    if (!isRecord(raw.draft)) throw bad('draft must be the workflow { name, nodes, edges, … } as save_workflow takes it')
    draft = raw.draft
  } else {
    draft = checkDraft(target, raw.draft)
  }
  return { target, title: line(raw.title, 'title', L.title), why: text(raw.why, 'why', L.why, true), evidence, draft }
}
