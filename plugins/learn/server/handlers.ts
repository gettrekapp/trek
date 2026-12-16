// learn.* (learn plugin): Learn From, its running passes, and the Settings view's read/edit/delete.
import { pluginError, type PluginHandler, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { searchKnowledge } from '../shared/search.ts'
import { KNOWLEDGE_KINDS, type KnowledgeKind } from '../shared/types.ts'
import type { EntryInput, KnowledgeStore } from './store.ts'
import type { Passes } from './passes.ts'

/** The most matches the Settings view's search lists */
const LIST_LIMIT = 200

export function learnHandlers(deps: { host: Pick<ServerPluginHost, 'isEnabled' | 'emit' | 'worktreeSessions'>; store: KnowledgeStore; passes: Passes }): Record<string, PluginHandler> {
  const { host, store, passes } = deps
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
  return {
    start: async (p) => {
      const projectId = project(p)
      const worktreeId = id(p, 'worktreeId')
      try {
        return await passes.start(projectId, worktreeId, 'learn')
      } catch (err) {
        // host.startGlobalSession's NOT_CONFIGURED is not a wire code: say it as a tool error
        if ((err as { code?: unknown }).code === 'NOT_CONFIGURED') throw pluginError('TOOL_ERROR', `This server can't start sessions: ${(err as Error).message}`)
        throw err
      }
    },
    // Minimal until the suggestion handlers land (Task 7 shares start's NOT_CONFIGURED mapping with it)
    suggest: async (p) => passes.start(project(p), id(p, 'worktreeId'), 'suggest'),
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
    }
  }
}
