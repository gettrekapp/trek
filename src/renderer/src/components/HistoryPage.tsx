import { useEffect, useMemo, useRef, useState } from 'react'
import { getBackend } from '../backend'
import { instanceForInfo, mergedWorktrees, tagStyle, useAppStore } from '../store'
import { revealTerminal } from '../terminals'
import { useFeatures } from '../useFeatures'
import { actorLabel, describeParts, groupByDay, mergeHistory, subjectLabel } from '../../../shared/historyText'
import { HISTORY_LEVELS, historyLevel, subjectType, type HistoryFeedType } from '../../../shared/historyLevel'
import type { HistoryEvent } from '../../../shared/model/history'
import type { GitWorktreeInfo } from '../../../shared/types'
import { DEFAULT_FILTERS, availableFilters, feedQuery, filtersKey, historyTypes, matchesFilters, subjectTarget, toggledFilters, withoutRepo, type HistoryActorFilter, type HistoryFilters, type SubjectTarget } from '../projectHistory'

interface Props {
  visible: boolean
}

const TYPE_LABELS: Record<HistoryFeedType, string> = { worktree: 'Worktrees', automation: 'Automations', workflow: 'Workflows', task: 'Tasks', session: 'Sessions' }
const ACTORS: { value: HistoryActorFilter | ''; label: string }[] = [
  { value: '', label: 'Anyone' },
  { value: 'user', label: 'You' },
  { value: 'mcp', label: 'Agents' },
  { value: 'trek', label: 'Trek' }
]

/** Each project's filters, kept while the window lives: closing the page and coming back keeps them. */
const filtersByProject = new Map<string, HistoryFilters>()

/** What a chip can lead to in this window right now */
interface ChipWorld {
  worktrees: readonly GitWorktreeInfo[]
  sessions: Readonly<Record<string, unknown>>
  /** The Tasks page is there (the feature, and Tasks on for the project) */
  tasks: boolean
  /** The Automations page is there */
  automations: boolean
}

/** Where a subject chip leads now, as words for its title; null when it leads nowhere (gone, or a page this window lacks). */
function chipDestination(target: SubjectTarget | null, world: ChipWorld): string | null {
  if (!target) return null
  if (target.kind === 'worktree') return world.worktrees.some((w) => w.repoId === target.repoId && w.branch === target.branch) ? `Show the worktree ${target.branch}` : null
  // subjectTarget already left out a workflow the project no longer has.
  if (target.kind === 'workflow') return 'Open the workflow'
  if (target.kind === 'page') {
    if (target.page === 'automations') return world.automations ? 'Open Automations' : null
    return world.tasks ? 'Open Tasks' : null
  }
  return Object.hasOwn(world.sessions, target.sessionId) ? 'Show this session' : null
}

/**
 * Everything that changed in the project, newest first, from the server's project feed
 * (`projectHistory`): worktrees, automations, tasks and sessions, at a level (Milestones, Changes,
 * Everything) and narrowed by type, repository, branch and who made the change. Loads when shown;
 * while open, new entries that pass the filters arrive live (`history.added`).
 */
export function HistoryPage({ visible }: Props): React.JSX.Element {
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const terminals = useAppStore((s) => s.terminals)
  const offline = useAppStore((s) => s.serverOffline)
  const projectId = useAppStore((s) => (s.serverWindow ? `${s.serverWindow.serverEntryId}\n${s.serverWindow.projectId}` : ''))
  const features = useFeatures()
  const tasksOn = useAppStore((s) => features.tasks && s.project?.tasksEnabled !== false)
  const projectWorkflows = project?.workflows
  // The project's workflow ids while the Workflows page is there; null without it.
  const workflowIds = useMemo(
    () => (features.workflows ? new Set((projectWorkflows ?? []).map((w) => w.id)) : null),
    [features.workflows, projectWorkflows]
  )
  const [chosen, setFiltersState] = useState<HistoryFilters>(() => filtersByProject.get(projectId) ?? DEFAULT_FILTERS)
  const repositories = project?.repositories ?? []
  // A repository chosen earlier and since removed: the filter falls back to every repository, so the
  // feed is never asked about a repository the server no longer has.
  const staleRepo = chosen.repoId !== null && project !== null && !repositories.some((r) => r.id === chosen.repoId)
  // The types this server's feed knows: an older one has no `workflow` (its chip is hidden, the type never asked for)
  const types = historyTypes(features)
  const filters: HistoryFilters = availableFilters(staleRepo ? withoutRepo(chosen) : chosen, types)
  useEffect(() => {
    // Stored as chosen (every type), less the repository
    if (staleRepo) filtersByProject.set(projectId, withoutRepo(chosen))
    // `chosen` is what `staleRepo` was computed from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staleRepo, projectId])
  const [events, setEvents] = useState<HistoryEvent[]>([])
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  // Bumped whenever the list is reset (and on cleanup): a page asked for earlier is then ignored.
  const generation = useRef(0)

  // Another project in this window: its own filters.
  useEffect(() => {
    setFiltersState(filtersByProject.get(projectId) ?? DEFAULT_FILTERS)
  }, [projectId])

  const setFilters = (next: HistoryFilters): void => {
    filtersByProject.set(projectId, next)
    setFiltersState(next)
  }

  const key = filtersKey(filters)
  useEffect(() => {
    generation.current++
    setEvents([])
    setMore(false)
    setError(null)
    setLoading(false)
    if (!visible || offline) return
    const mine = generation.current
    const backend = getBackend()
    setLoading(true)
    const off = backend.history.onRecorded((event) => {
      if (matchesFilters(event, filters)) setEvents((list) => mergeHistory(list, [event]))
      // A newer version of a listed entry that no longer matches (an edit coalesced into it): it goes.
      else setEvents((list) => (list.some((e) => e.id === event.id) ? list.filter((e) => e.id !== event.id) : list))
    })
    backend.history
      .feed(feedQuery(filters, undefined, types))
      .then(
        (page) => {
          if (generation.current !== mine) return
          setEvents((list) => mergeHistory(list, page.events))
          setMore(page.more)
        },
        (err: unknown) => {
          if (generation.current === mine) setError(backend.errors.inline(err) ?? 'Could not load the history')
        }
      )
      .finally(() => {
        if (generation.current === mine) setLoading(false)
      })
    return () => {
      generation.current++
      off()
    }
    // `key` stands for `filters`: a new object with the same filters does not reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, offline, key, projectId, reload])

  const loadOlder = (): void => {
    const oldest = events[events.length - 1]
    if (!oldest) return
    const mine = generation.current
    const backend = getBackend()
    setError(null)
    setLoading(true)
    backend.history
      .feed(feedQuery(filters, oldest.id, types))
      .then(
        (page) => {
          if (generation.current !== mine) return
          setEvents((list) => mergeHistory(list, page.events))
          setMore(page.more)
        },
        (err: unknown) => {
          if (generation.current === mine) setError(backend.errors.inline(err) ?? 'Could not load the history')
        }
      )
      .finally(() => {
        if (generation.current === mine) setLoading(false)
      })
  }

  const worktrees = project ? mergedWorktrees(project, hostWorktrees) : []
  const branches = filters.repoId ? [...new Set(worktrees.filter((w) => w.repoId === filters.repoId && w.branch).map((w) => w.branch as string))].sort() : []
  const severalRepos = repositories.length > 1
  const repoName = (repoId: string | undefined): string | undefined => repositories.find((r) => r.id === repoId)?.name

  const toggleType = (type: HistoryFeedType): void => {
    // At least one type stays on; one this server doesn't know stays on in storage.
    const next = toggledFilters(filters, type, types)
    if (next) setFilters(next)
  }

  const go = (target: SubjectTarget): void => {
    const store = useAppStore.getState()
    if (target.kind === 'worktree') {
      const info = worktrees.find((w) => w.repoId === target.repoId && w.branch === target.branch)
      if (!info || !store.project) return
      // Selecting a worktree closes the page.
      store.selectWorktree({ path: info.path }, instanceForInfo(store.project, info)?.id)
    } else if (target.kind === 'page') {
      store.toggleProjectPage(target.page)
    } else if (target.kind === 'workflow') {
      store.showWorkflow(target.workflowId)
    } else if (Object.hasOwn(store.terminals, target.sessionId)) {
      revealTerminal(target.sessionId)
    }
  }

  return (
    <div className="history-page" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="history-page-header">
        <h2>History</h2>
        <div className="history-level" role="group" aria-label="Level">
          {HISTORY_LEVELS.map(({ level, label }) => (
            <button key={level} aria-pressed={filters.level === level} className={filters.level === level ? 'active' : ''} onClick={() => setFilters({ ...filters, level })}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="history-filters">
        <div className="history-types" role="group" aria-label="Show">
          {types.map((type) => {
            const on = filters.types.includes(type)
            return (
              <button
                key={type}
                className={`history-type history-type-${type}${on ? ' active' : ''}`}
                aria-pressed={on}
                aria-disabled={on && filters.types.length === 1 ? true : undefined}
                title={on && filters.types.length === 1 ? 'At least one kind stays shown' : undefined}
                onClick={() => toggleType(type)}
              >
                {TYPE_LABELS[type]}
              </button>
            )
          })}
        </div>
        {repositories.length > 0 && (
          <select aria-label="Repository" value={filters.repoId ?? ''} onChange={(e) => setFilters({ ...filters, repoId: e.target.value || null, branch: null })}>
            <option value="">All repositories</option>
            {repositories.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        {filters.repoId && (
          <select aria-label="Branch" value={filters.branch ?? ''} onChange={(e) => setFilters({ ...filters, branch: e.target.value || null })}>
            <option value="">All branches</option>
            {/* A branch chosen earlier whose worktree has gone stays choosable. */}
            {[...new Set([...branches, ...(filters.branch ? [filters.branch] : [])])].map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        )}
        <select aria-label="Who" value={filters.actor ?? ''} onChange={(e) => setFilters({ ...filters, actor: (e.target.value || null) as HistoryActorFilter | null })}>
          {ACTORS.map((a) => (
            <option key={a.value} value={a.value}>
              {a.label}
            </option>
          ))}
        </select>
      </div>
      <div className="history-list">
        {error && (
          <div className="history-error" role="alert">
            {error}
            {events.length === 0 && (
              <button className="panel-btn history-retry" onClick={() => setReload((n) => n + 1)}>
                Retry
              </button>
            )}
          </div>
        )}
        {offline && events.length === 0 && !error && <div className="history-empty muted">Not connected to the server.</div>}
        {!offline && !loading && !error && events.length === 0 && (
          <div className="history-empty muted">
            Nothing at this level yet.
            {filters.level < 3 && (
              <>
                {' '}
                <button className="link-button" onClick={() => setFilters({ ...filters, level: 3 })}>
                  Show everything
                </button>
              </>
            )}
          </div>
        )}
        {groupByDay(events).map((group) => (
          <div key={group.day} className="history-day">
            <h4 className="history-day-label">{group.day}</h4>
            {group.events.map((e) => {
              const type = subjectType(e)
              const target = subjectTarget(e, workflowIds)
              const destination = chipDestination(target, { worktrees, sessions: terminals, tasks: tasksOn, automations: features.automations })
              // Task started names its branch already.
              const where = e.subject && e.kind !== 'task.started' ? e.context : undefined
              const repo = severalRepos ? repoName(e.subject ? e.context?.repoId : e.repoId) : undefined
              return (
                <div key={e.id} className={`history-row history-level-${historyLevel(e)}`} data-kind={e.kind}>
                  <time className="history-time" dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toLocaleString()}>
                    {new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </time>
                  <div className="history-body">
                    <div className="history-text">
                      <button
                        className={`history-subject history-subject-${type}`}
                        disabled={destination === null}
                        title={`${TYPE_LABELS[type].slice(0, -1)}${repo ? ` in ${repo}` : ''}${destination ? ` · ${destination}` : target || (type === 'workflow' && workflowIds) ? ' · no longer here' : ''}`}
                        onClick={() => target && go(target)}
                      >
                        <span className="history-subject-name">{subjectLabel(e)}</span>
                      </button>
                      {describeParts(e).map((part, i) =>
                        typeof part === 'string' ? (
                          <span key={i}>{part}</span>
                        ) : (
                          <span key={i} className="chip history-chip" style={part.color ? tagStyle({ id: part.id ?? part.text, name: part.text, color: part.color }) : undefined}>
                            {part.text}
                          </span>
                        )
                      )}
                      {where && <span className="history-context muted">on {where.branch}</span>}
                      <span className={`history-actor history-actor-${e.actor.kind}`}>{actorLabel(e.actor)}</span>
                    </div>
                    {e.reason && <div className="history-reason">{e.reason}</div>}
                    {e.detail && <div className="history-detail">{e.detail}</div>}
                  </div>
                </div>
              )
            })}
          </div>
        ))}
        {more && (
          <button className="panel-btn history-more" disabled={loading || offline} title={offline ? 'Server disconnected' : undefined} onClick={loadOlder}>
            Load older
          </button>
        )}
      </div>
    </div>
  )
}
