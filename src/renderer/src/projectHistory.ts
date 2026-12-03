// The History page's pure parts: its filters, the feed query they make, whether a live entry
// belongs, and where a subject chip leads. Pure: imported by tests.
import { DEFAULT_HISTORY_LEVEL, HISTORY_FEED_TYPES, historyLevel, subjectType, type HistoryFeedType, type HistoryLevel } from '../../shared/historyLevel.ts'
import type { HistoryEvent } from '../../shared/model/history'
import type { HistoryFeedQuery } from './backend'
import type { BackendFeatures } from './backendFeatures'

export type HistoryActorFilter = 'user' | 'mcp' | 'trek'

export interface HistoryFilters {
  level: HistoryLevel
  /** At least one */
  types: readonly HistoryFeedType[]
  repoId: string | null
  /** Only with `repoId` */
  branch: string | null
  actor: HistoryActorFilter | null
}

export const DEFAULT_FILTERS: HistoryFilters = { level: DEFAULT_HISTORY_LEVEL, types: [...HISTORY_FEED_TYPES], repoId: null, branch: null, actor: null }

/** The types this server's feed knows (its chips): `workflow` only with the `workflows` capability */
export function historyTypes(features: Pick<BackendFeatures, 'workflows'>): readonly HistoryFeedType[] {
  return features.workflows ? HISTORY_FEED_TYPES : HISTORY_FEED_TYPES.filter((t) => t !== 'workflow')
}

/** The filters with only the types the server knows (none left: all of them) */
export function availableFilters(f: HistoryFilters, available: readonly HistoryFeedType[]): HistoryFilters {
  const types = f.types.filter((t) => available.includes(t))
  if (types.length === f.types.length) return f
  return { ...f, types: types.length ? types : [...available] }
}

/**
 * The filters to store after a type chip is pressed (null: no change, the last type shown stays on).
 * Stored in terms of every type: one this server doesn't know stays on, for a server that does.
 */
export function toggledFilters(filters: HistoryFilters, type: HistoryFeedType, available: readonly HistoryFeedType[]): HistoryFilters | null {
  const on = filters.types.includes(type)
  if (on && filters.types.filter((t) => available.includes(t)).length === 1) return null
  return { ...filters, types: HISTORY_FEED_TYPES.filter((t) => (t === type ? !on : filters.types.includes(t) || !available.includes(t))) }
}

/** A stale repository filter as stored: every repository, the other choices kept */
export const withoutRepo = (f: HistoryFilters): HistoryFilters => ({ ...f, repoId: null, branch: null })

/** The feed request for these filters: only what narrows, plus the level. `available`: the types the server knows */
export function feedQuery(f: HistoryFilters, before?: string, available: readonly HistoryFeedType[] = HISTORY_FEED_TYPES): HistoryFeedQuery {
  return {
    level: f.level,
    ...(available.some((t) => !f.types.includes(t)) ? { types: f.types } : {}),
    ...(f.repoId ? { repoId: f.repoId } : {}),
    ...(f.repoId && f.branch ? { branch: f.branch } : {}),
    ...(f.actor ? { actor: f.actor } : {}),
    ...(before ? { before } : {})
  }
}

/** Whether a live entry (`history.added`) belongs in the list these filters show */
export function matchesFilters(e: HistoryEvent, f: HistoryFilters): boolean {
  const repoId = e.subject ? e.context?.repoId : e.repoId
  const branch = e.subject ? e.context?.branch : e.branch
  return (
    historyLevel(e) <= f.level &&
    f.types.includes(subjectType(e)) &&
    (f.repoId === null || repoId === f.repoId) &&
    (f.repoId === null || f.branch === null || branch === f.branch) &&
    (f.actor === null || e.actor.kind === f.actor)
  )
}

export type SubjectTarget =
  | { kind: 'worktree'; repoId: string; branch: string }
  | { kind: 'page'; page: 'automations' | 'tasks' }
  | { kind: 'workflow'; workflowId: string }
  | { kind: 'session'; sessionId: string }

/**
 * Where an entry's subject chip leads, if anywhere. `workflowIds`: the project's workflows while this
 * window has the Workflows page (null without it); a workflow not among them (deleted) leads nowhere,
 * so the page never opens on a missing workflow.
 */
export function subjectTarget(e: HistoryEvent, workflowIds: ReadonlySet<string> | null = null): SubjectTarget | null {
  if (!e.subject) return e.repoId && e.branch ? { kind: 'worktree', repoId: e.repoId, branch: e.branch } : null
  if (e.subject.type === 'automation') return { kind: 'page', page: 'automations' }
  if (e.subject.type === 'task') return { kind: 'page', page: 'tasks' }
  if (e.subject.type === 'workflow') return workflowIds?.has(e.subject.id) ? { kind: 'workflow', workflowId: e.subject.id } : null
  return { kind: 'session', sessionId: e.subject.id }
}

/** Changes whenever the filters do: the list reloads on it */
export const filtersKey = (f: HistoryFilters): string => JSON.stringify([f.level, [...f.types].sort(), f.repoId, f.branch, f.actor])
