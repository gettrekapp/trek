// Worker servers: the home project as published, with each worker's worktrees appended to the
// matching repository (approach A, spec section 2). Pure: home's own state is never changed.
import type { Project, ServerLoad, Session, WorkerStatus, Worktree } from '../../../src/shared/model/types'
import type { AttentionTopic } from '../../../src/shared/model/topics.ts'
import type { ServerLabels } from '../../../src/shared/serverLabels.ts'
import { encodePtyId } from './ptyIds.ts'

/** What home knows about one attached worker, for one home project. */
export interface WorkerView {
  workerId: string
  name: string
  /** Its runtime index, for pty ids */
  index: number
  /** The worker project's mirrored tree, or null before the first snapshot */
  project: Project | null
  /** The link is down: rows are the last known state */
  offline: boolean
  /** Home repository id → the worker project's repository id */
  repoMap: Record<string, string>
  status: WorkerStatus
}

// While the worker is offline its sessions show no pty: home's relay for them is gone, so clients
// detach (as from a session that stopped) and attach again, with a fresh replay, once it is back.
function overlaySession(s: Session, index: number, offline: boolean): Session {
  if (!s.ptyId) return s
  if (offline) {
    const { ptyId: _gone, ...rest } = s
    return rest
  }
  return { ...s, ptyId: encodePtyId(index, s.ptyId) }
}

// Worker rows keep the worker's own path, prNotice, review and missing: clients must check `server`
// before any machine-local action on `path`.
function overlayRow(w: Worktree, view: WorkerView, repoPath: string): Worktree {
  return {
    ...w,
    sessions: w.sessions.map((s) => overlaySession(s, view.index, view.offline)),
    server: { id: view.workerId, name: view.name },
    // 2c-2a: the worker's clone, for [repo_path]; it may be the same path as home's clone
    serverRepoPath: repoPath,
    ...(view.offline ? { serverOffline: true } : {})
  }
}

const warned = new Set<string>()
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  if (warned.size > 1000) warned.clear()
  warned.add(key)
  console.warn(`[workers] ${message}`)
}

/** Home's own worktree and session ids: a worker row reusing one is left out (ids must not be ambiguous). */
function homeIds(project: Project): Set<string> {
  const ids = new Set<string>()
  for (const s of project.globalSessions) ids.add(s.id)
  for (const r of project.repositories) {
    for (const w of r.worktrees) {
      ids.add(w.id)
      for (const s of w.sessions) ids.add(s.id)
    }
  }
  return ids
}

export interface WorktreeOwner {
  workerId: string
  /** The worker project's repository id */
  repoId: string
  homeRepoId: string
}

export interface OwnershipIndex {
  worktrees: Map<string, WorktreeOwner>
  /** Session id → worker id */
  sessions: Map<string, string>
}

/** The project as published and who owns its worker rows: one pass, so the index has exactly the rows shown. */
export interface Composed {
  project: Project
  index: OwnershipIndex
}

/**
 * The project to publish (with no workers attached, `project` itself) and its ownership index.
 * The index has exactly the worker rows the overlay shows (ids are the worker's own; ptys go by
 * `decodePtyId`): a row reusing one of home's ids is in neither. A session id two workers both
 * report is in the index for neither (a bridged call naming it is refused), though both rows show.
 */
export function composeWithIndex(project: Project, views: readonly WorkerView[], homeLoad: ServerLoad | undefined, homeLabels: ServerLabels | undefined): Composed {
  const index: OwnershipIndex = { worktrees: new Map(), sessions: new Map() }
  if (!project.workers || project.workers.length === 0) return { project, index }
  const taken = homeIds(project)
  /** Worker row ids already shown, first worker wins */
  const shown = new Set<string>()
  /** Session ids two workers report */
  const ambiguous = new Set<string>()
  // Rows go by id (clients too, since the same-path follow-up): a worker row may share a path with home's or another's
  const keep = (w: Worktree, v: WorkerView): boolean => {
    const clash = taken.has(w.id)
      ? `worktree ${w.id} has the id of one of home's`
      : w.sessions.find((s) => taken.has(s.id))
        ? `a session of worktree ${w.id} has the id of one of home's`
        : shown.has(w.id)
          ? `worktree ${w.id} is another worker's id too`
          : null
    if (clash) {
      warnOnce(`${v.workerId}:${w.id}`, `worker ${v.name}: ${clash}; its row is left out`)
      return false
    }
    shown.add(w.id)
    return true
  }
  const own = (w: Worktree, v: WorkerView, repoId: string, homeRepoId: string): void => {
    index.worktrees.set(w.id, { workerId: v.workerId, repoId, homeRepoId })
    for (const s of w.sessions) {
      const owner = index.sessions.get(s.id)
      if (owner !== undefined && owner !== v.workerId) {
        ambiguous.add(s.id)
        warnOnce(`session:${s.id}`, `session ${s.id} is reported by two workers; neither may act as it`)
      } else index.sessions.set(s.id, v.workerId)
    }
  }
  const workerStatus: Record<string, WorkerStatus> = {}
  for (const w of project.workers) workerStatus[w.id] = { state: 'connecting' }
  for (const v of views) workerStatus[v.workerId] = v.status
  // A worker repository shows under the first home repository that maps to it.
  const used = new Set<string>()
  const out: Project = {
    ...project,
    workerStatus,
    ...(homeLoad ? { homeLoad } : {}),
    ...(homeLabels ? { homeLabels } : {}),
    repositories: project.repositories.map((repo) => {
      const extra: Worktree[] = []
      for (const v of views) {
        const workerRepoId = v.repoMap[repo.id]
        const workerRepo = workerRepoId ? v.project?.repositories.find((r) => r.id === workerRepoId) : undefined
        if (!workerRepoId || !workerRepo || used.has(`${v.workerId}:${workerRepoId}`)) continue
        used.add(`${v.workerId}:${workerRepoId}`)
        for (const w of workerRepo.worktrees) {
          // 2c-2b: the worker's main checkout is a row too ("main checkout · <name>"), for its stack and Promote
          if (!keep(w, v)) continue
          own(w, v, workerRepoId, repo.id)
          extra.push(overlayRow(w, v, workerRepo.path))
        }
      }
      return extra.length === 0 ? repo : { ...repo, worktrees: [...repo.worktrees, ...extra] }
    })
  }
  for (const id of ambiguous) index.sessions.delete(id)
  return { project: out, index }
}

/** The project to publish. With no workers attached, `project` itself. */
export function composeProject(project: Project, views: readonly WorkerView[], homeLoad: ServerLoad | undefined, homeLabels: ServerLabels | undefined): Project {
  return composeWithIndex(project, views, homeLoad, homeLabels).project
}

/** Who owns each worker row and session, as `composeWithIndex` gives it. */
export function ownershipIndex(project: Project, views: readonly WorkerView[]): OwnershipIndex {
  return composeWithIndex(project, views, undefined, undefined).index
}

/**
 * F1: the worker rows a client that keys rows by path (one older than the same-path follow-up, which
 * declares no `rowsById` in its hello) must not see: a worker row at one of home's repository or
 * worktree paths, or at the path of a worker row shown before it (the old overlay's rule, first wins).
 * Such a client maps a path to one row, so two rows on one path would send home's row's calls to the worker.
 */
export function legacyHiddenRows(project: Project): Set<string> {
  const hidden = new Set<string>()
  if (!project.workers?.length) return hidden
  const homePaths = new Set<string>()
  for (const r of project.repositories) {
    homePaths.add(r.path)
    for (const w of r.worktrees) if (w.server === undefined) homePaths.add(w.path)
  }
  const shownPaths = new Set<string>()
  for (const r of project.repositories) {
    for (const w of r.worktrees) {
      if (w.server === undefined) continue
      if (homePaths.has(w.path) || shownPaths.has(w.path)) hidden.add(w.id)
      else shownPaths.add(w.path)
    }
  }
  return hidden
}

/** F1: the project as a path-keyed client gets it: `legacyHiddenRows` left out; nothing to hide: `project` itself. */
export function legacyPathView(project: Project): Project {
  const hidden = legacyHiddenRows(project)
  if (hidden.size === 0) return project
  return {
    ...project,
    repositories: project.repositories.map((r) =>
      r.worktrees.some((w) => hidden.has(w.id)) ? { ...r, worktrees: r.worktrees.filter((w) => !hidden.has(w.id)) } : r
    )
  }
}

/** F1: the attention topic for a path-keyed client: the entries of rows it doesn't see (project id → hidden row ids) left out. */
export function legacyAttentionView(topic: AttentionTopic, hidden: ReadonlyMap<string, ReadonlySet<string>>): AttentionTopic {
  const isHidden = (e: AttentionTopic['entries'][number]): boolean => e.worktreeId !== null && hidden.get(e.projectId)?.has(e.worktreeId) === true
  if (!topic.entries.some(isHidden)) return topic
  return { ...topic, entries: topic.entries.filter((e) => !isHidden(e)) }
}
