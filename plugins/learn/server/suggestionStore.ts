// Suggest improvements' store (learn plugin): suggestions.json, keyed by project — the suggestions, and the sessions
// a suggestion pass has read (kept apart from Learn From's learned ones, so each mode reads a session once).
import { randomUUID } from 'node:crypto'
import { pluginError } from '../../../src/shared/plugins/server.ts'
import type { Suggestion, SuggestionDraft, SuggestionStatus } from '../shared/suggestions.ts'
import { readJsonStore, writeJsonStore } from './jsonFile.ts'

interface ProjectSuggestions { suggestions: Suggestion[]; suggestedFrom: string[] }
interface FileShape { version: 1; projects: Record<string, ProjectSuggestions> }

export type NewSuggestion = Omit<Suggestion, 'id' | 'createdAt' | 'updatedAt'>
export interface SuggestionChange { status?: SuggestionStatus; applied?: { id: string; at: string }; draft?: SuggestionDraft }

export interface SuggestionStore {
  /** Newest first; copies */
  list(projectId: string): Suggestion[]
  get(projectId: string, id: string): Suggestion | undefined
  add(projectId: string, s: NewSuggestion): Suggestion
  /** NOT_FOUND when there is none; the caller checks the change is allowed */
  update(projectId: string, id: string, change: SuggestionChange): Suggestion
  isSuggested(projectId: string, sessionId: string): boolean
  markSuggested(projectId: string, sessionIds: readonly string[]): void
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function createSuggestionStore(opts: { file: string; now?: () => string; newId?: () => string; warn: (m: string) => void }): SuggestionStore {
  const now = opts.now ?? (() => new Date().toISOString())
  const newId = opts.newId ?? randomUUID
  const data: FileShape = readJsonStore(
    opts.file,
    'suggestions',
    (parsed) => {
      if (!isRecord(parsed) || !isRecord(parsed.projects)) throw new Error('not a suggestions file')
      for (const [id, p] of Object.entries(parsed.projects)) {
        if (!isRecord(p)) throw new Error(`project ${id} is not an object`)
        p.suggestions ??= []
        p.suggestedFrom ??= []
      }
      return parsed as unknown as FileShape
    },
    () => ({ version: 1, projects: {} }),
    opts.warn
  )
  const write = (): void => writeJsonStore(opts.file, data)
  const project = (id: string): ProjectSuggestions => (data.projects[id] ??= { suggestions: [], suggestedFrom: [] })
  const find = (projectId: string, id: string): Suggestion | undefined => data.projects[projectId]?.suggestions.find((s) => s.id === id)

  return {
    list: (projectId) => structuredClone(data.projects[projectId]?.suggestions ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    get(projectId, id) {
      const s = find(projectId, id)
      return s && structuredClone(s)
    },
    add(projectId, s) {
      const at = now()
      const saved: Suggestion = { ...structuredClone(s), id: newId(), createdAt: at, updatedAt: at }
      project(projectId).suggestions.push(saved)
      write()
      return structuredClone(saved)
    },
    update(projectId, id, change) {
      const s = find(projectId, id)
      if (!s) throw pluginError('NOT_FOUND', `No suggestion "${id}"`)
      if (change.status) s.status = change.status
      if (change.applied) s.applied = { ...change.applied }
      if (change.draft) s.draft = structuredClone(change.draft)
      s.updatedAt = now()
      write()
      return structuredClone(s)
    },
    isSuggested: (projectId, sessionId) => data.projects[projectId]?.suggestedFrom.includes(sessionId) ?? false,
    markSuggested(projectId, sessionIds) {
      const p = project(projectId)
      p.suggestedFrom = [...new Set([...p.suggestedFrom, ...sessionIds])]
      write()
    }
  }
}
