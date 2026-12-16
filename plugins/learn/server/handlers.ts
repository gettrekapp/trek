// learn.* (learn plugin): Learn From and Suggest improvements, their running passes, the Settings view's knowledge
// read/edit/delete, and its suggestions' list/edit/accept/dismiss/restore.
import { pluginError, type PluginHandler, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { searchKnowledge } from '../shared/search.ts'
import { KNOWLEDGE_KINDS, type KnowledgeKind, type PassMode } from '../shared/types.ts'
import {
  SUGGESTION_STATUSES,
  SUGGESTION_TARGETS,
  TARGET_NAMES,
  type AutomationDraft,
  type EditableTarget,
  type QuickButtonDraft,
  type SessionTypeDraft,
  type Suggestion,
  type SuggestionStatus,
  type SuggestionTarget,
  type TaskDraft
} from '../shared/suggestions.ts'
import { checkDraft } from './drafts.ts'
import type { SuggestionStore } from './suggestionStore.ts'
import type { EntryInput, KnowledgeStore } from './store.ts'
import type { Passes } from './passes.ts'

/** The most matches the Settings view's search lists */
const LIST_LIMIT = 200

export function learnHandlers(deps: {
  host: Pick<ServerPluginHost, 'isEnabled' | 'emit' | 'log' | 'worktreeSessions' | 'addQuickButton' | 'addAutomation' | 'addSessionType' | 'addTask'>
  store: KnowledgeStore
  suggestions: SuggestionStore
  passes: Passes
  now?: () => string
}): Record<string, PluginHandler> {
  const { host, store, suggestions, passes } = deps
  const now = deps.now ?? (() => new Date().toISOString())
  const project = (p: Record<string, unknown>): string => {
    if (typeof p.projectId !== 'string' || !p.projectId) throw pluginError('BAD_REQUEST', 'projectId is required')
    if (!host.isEnabled(p.projectId)) throw pluginError('BAD_REQUEST', 'The Learn plugin is off in this project')
    return p.projectId
  }
  const id = (p: Record<string, unknown>, field = 'id'): string => {
    if (typeof p[field] !== 'string' || !p[field]) throw pluginError('BAD_REQUEST', `${field} is required`)
    return p[field] as string
  }
  const changed = (projectId: string): void => {
    host.emit(projectId, 'changed', { projectId })
  }
  /** host.* throws NOT_CONFIGURED (not a wire code) on a server without sessions or project setup: say it as a tool error */
  const asWireError = (err: unknown, what: string): never => {
    if ((err as { code?: unknown }).code === 'NOT_CONFIGURED') throw pluginError('TOOL_ERROR', `This server can't ${what}: ${(err as Error).message}`)
    throw err
  }
  const startPass = async (p: Record<string, unknown>, mode: PassMode) => {
    const projectId = project(p)
    const worktreeId = id(p, 'worktreeId')
    try {
      return await passes.start(projectId, worktreeId, mode)
    } catch (err) {
      return asWireError(err, 'start sessions')
    }
  }
  /** The suggestion, in the status the change needs (CONFLICT otherwise) */
  const suggestionIn = (projectId: string, suggestionId: string, status: SuggestionStatus): Suggestion => {
    const s = suggestions.get(projectId, suggestionId)
    if (!s) throw pluginError('NOT_FOUND', `No suggestion "${suggestionId}"`)
    if (s.status !== status) throw pluginError('CONFLICT', `That suggestion is ${s.status}, not ${status}`)
    return s
  }
  const apply = (projectId: string, s: Suggestion): Promise<{ id: string }> => {
    switch (s.target) {
      case 'quick-button': return host.addQuickButton(projectId, s.draft as QuickButtonDraft)
      case 'automation': return host.addAutomation(projectId, s.draft as AutomationDraft)
      case 'session-type': return host.addSessionType(projectId, s.draft as SessionTypeDraft)
      case 'task': return host.addTask(projectId, s.draft as TaskDraft)
      default: throw pluginError('BAD_REQUEST', 'A workflow suggestion is saved when it is made')
    }
  }
  /** projectId/suggestionId of accepts in flight: a second one is refused (two windows) */
  const accepting = new Set<string>()
  const move = (p: Record<string, unknown>, from: SuggestionStatus, to: SuggestionStatus): Suggestion => {
    const projectId = project(p)
    const s = suggestionIn(projectId, id(p), from)
    if (accepting.has(`${projectId}/${s.id}`)) throw pluginError('CONFLICT', 'That suggestion is being accepted')
    const updated = suggestions.update(projectId, s.id, { status: to })
    changed(projectId)
    return updated
  }
  return {
    start: (p) => startPass(p, 'learn'),
    suggest: (p) => startPass(p, 'suggest'),
    status: (p) => ({ running: passes.running(project(p)) }),
    list: (p) => {
      const projectId = project(p)
      const all = store.list(projectId)
      const query = typeof p.query === 'string' ? p.query.trim() : ''
      if (p.kind !== undefined && !KNOWLEDGE_KINDS.includes(p.kind as KnowledgeKind)) throw pluginError('BAD_REQUEST', 'kind must be "decision" or "convention"')
      const kind = p.kind as KnowledgeKind | undefined
      const tag = typeof p.tag === 'string' && p.tag ? p.tag.trim().toLowerCase() : undefined
      const filtered = query
        ? searchKnowledge(all, { query, kind, includeSuperseded: true, limit: LIST_LIMIT, maxLimit: LIST_LIMIT }).map((r) => all.find((e) => e.id === r.id)!)
        : [...all].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).filter((e) => !kind || e.kind === kind)
      return { entries: tag ? filtered.filter((e) => e.tags.includes(tag)) : filtered }
    },
    get: (p) => {
      const entry = store.get(project(p), id(p))
      if (!entry) throw pluginError('NOT_FOUND', `No knowledge entry "${String(p.id)}"`)
      return entry
    },
    save: (p) => {
      const projectId = project(p)
      // store.save checks and normalises the entry; the Settings view's lists replace the entry's
      const result = store.save(projectId, p.entry as EntryInput, [], { replaceLists: true })
      changed(projectId)
      return result
    },
    delete: (p) => {
      const projectId = project(p)
      store.delete(projectId, id(p))
      changed(projectId)
      return {}
    },
    forget: (p) => {
      const projectId = project(p)
      const sessions = host.worktreeSessions(projectId, id(p, 'worktreeId')).map((s) => s.terminalId)
      const forgotten = store.forget(projectId, sessions)
      changed(projectId)
      return { forgotten }
    },
    suggestions: (p) => {
      const projectId = project(p)
      if (p.status !== undefined && !SUGGESTION_STATUSES.includes(p.status as SuggestionStatus)) throw pluginError('BAD_REQUEST', `status must be one of ${SUGGESTION_STATUSES.join(', ')}`)
      if (p.target !== undefined && !SUGGESTION_TARGETS.includes(p.target as SuggestionTarget)) throw pluginError('BAD_REQUEST', `target must be one of ${SUGGESTION_TARGETS.join(', ')}`)
      return { suggestions: suggestions.list(projectId).filter((s) => (p.status === undefined || s.status === p.status) && (p.target === undefined || s.target === p.target)) }
    },
    updateSuggestion: (p) => {
      const projectId = project(p)
      const s = suggestionIn(projectId, id(p), 'open')
      if (s.target === 'workflow') throw pluginError('BAD_REQUEST', 'A workflow is changed on the Workflows page')
      if (accepting.has(`${projectId}/${s.id}`)) throw pluginError('CONFLICT', 'That suggestion is being accepted')
      const updated = suggestions.update(projectId, s.id, { draft: checkDraft(s.target as EditableTarget, p.draft) })
      changed(projectId)
      return updated
    },
    accept: async (p) => {
      const projectId = project(p)
      const s = suggestionIn(projectId, id(p), 'open')
      const k = `${projectId}/${s.id}`
      if (accepting.has(k)) throw pluginError('CONFLICT', 'That suggestion is being accepted')
      accepting.add(k)
      try {
        let applied: { id: string }
        try {
          applied = await apply(projectId, s)
        } catch (err) {
          return asWireError(err, 'add to the project')
        }
        let updated: Suggestion
        try {
          updated = suggestions.update(projectId, s.id, { status: 'accepted', applied: { id: applied.id, at: now() } })
        } catch (err) {
          // The item is in the project already: say so, rather than leave it looking unaccepted with no word why
          const name = TARGET_NAMES[s.target][0]
          host.log.warn(`[learn] suggestion ${s.id} (${name} ${applied.id}) was added but its record could not be saved: ${(err as Error).message}`)
          changed(projectId)
          throw pluginError('TOOL_ERROR', `The ${name} was added, but the suggestion's record couldn't be saved (${(err as Error).message}); don't accept it again`)
        }
        changed(projectId)
        return updated
      } finally {
        accepting.delete(k)
      }
    },
    dismiss: (p) => move(p, 'open', 'dismissed'),
    restore: (p) => move(p, 'dismissed', 'open')
  }
}
