// Worker servers 2c-1: home's view of each worker's sessions changing, from the mirrored snapshots (spec 3.4). What home's
// session manager reports for its own sessions (status, decision, closed), for a workflow run waiting on a worker's
// session. Pure: WorkerHub feeds it its link views on every change; server.ts hands the events to the workflow engine
// only (never the activity feed: plugins, the campsite and the decision recorder hear home's own sessions alone)
import type { Project } from '../../../src/shared/model/types.ts'
import type { WorkerView } from './overlay.ts'

export type WorkerSessionEvent =
  | { type: 'session.status'; projectId: string; workerId: string; sessionId: string; worktreeId: string; from: string; to: string }
  | { type: 'session.decision'; projectId: string; workerId: string; sessionId: string; worktreeId: string; state: 'asked' | 'answered' | 'dismissed' }
  | { type: 'session.closed'; projectId: string; workerId: string; sessionId: string; worktreeId: string }
  | { type: 'worker.state'; projectId: string; workerId: string; offline: boolean }

interface Seen {
  status: string
  decision: boolean
  worktreeId: string
}

interface WorkerSeen {
  offline: boolean
  /** The last snapshot's sessions while connected; undefined before the first snapshot */
  sessions: Map<string, Seen> | undefined
}

/** Working and attention: a turn is under way (an answer typed in moves the session there) */
const BUSY = new Set(['working', 'attention'])

function sessionsOf(project: Project): Map<string, Seen> {
  const out = new Map<string, Seen>()
  for (const repo of project.repositories) {
    for (const w of repo.worktrees) for (const s of w.sessions) out.set(s.id, { status: s.status, decision: s.decision !== undefined, worktreeId: w.id })
  }
  return out
}

export class WorkerSessionWatch {
  private readonly emit: (event: WorkerSessionEvent) => void
  private readonly projects = new Map<string, Map<string, WorkerSeen>>()

  constructor(emit: (event: WorkerSessionEvent) => void) {
    this.emit = emit
  }

  /** A project's links as they are now (WorkerHub.changed) */
  seen(projectId: string, views: readonly WorkerView[]): void {
    const workers = this.projects.get(projectId) ?? new Map<string, WorkerSeen>()
    this.projects.set(projectId, workers)
    const present = new Set<string>()
    for (const v of views) {
      present.add(v.workerId)
      const prev = workers.get(v.workerId)
      if (v.offline) {
        // Nothing while the link is down: the last snapshot stays the baseline for the reconnect's diff
        if (prev && !prev.offline) this.emit({ type: 'worker.state', projectId, workerId: v.workerId, offline: true })
        workers.set(v.workerId, { offline: true, sessions: prev?.sessions })
        continue
      }
      if (!v.project) {
        workers.set(v.workerId, { offline: false, sessions: prev?.sessions })
        continue
      }
      const now = sessionsOf(v.project)
      if (prev?.sessions) this.diff(projectId, v.workerId, prev.sessions, now)
      workers.set(v.workerId, { offline: false, sessions: now })
      if (prev?.offline) this.emit({ type: 'worker.state', projectId, workerId: v.workerId, offline: false })
    }
    // Detached (its link removed): each session it had is closed for home
    for (const [workerId, prev] of [...workers]) {
      if (present.has(workerId)) continue
      for (const [sessionId, s] of prev.sessions ?? []) this.emit({ type: 'session.closed', projectId, workerId, sessionId, worktreeId: s.worktreeId })
      workers.delete(workerId)
    }
    if (workers.size === 0) this.projects.delete(projectId)
  }

  /** Shutdown or a deleted project: dropped without events */
  forget(projectId: string): void {
    this.projects.delete(projectId)
  }

  private diff(projectId: string, workerId: string, before: Map<string, Seen>, after: Map<string, Seen>): void {
    for (const [sessionId, s] of after) {
      const old = before.get(sessionId) ?? { status: 'idle', decision: false, worktreeId: s.worktreeId }
      const base = { projectId, workerId, sessionId, worktreeId: s.worktreeId }
      // As the manager's reportChange: the status first, then the decision
      if (old.status !== s.status) this.emit({ type: 'session.status', ...base, from: old.status, to: s.status })
      if (!old.decision && s.decision) this.emit({ type: 'session.decision', ...base, state: 'asked' })
      else if (old.decision && !s.decision) this.emit({ type: 'session.decision', ...base, state: BUSY.has(s.status) ? 'answered' : 'dismissed' })
    }
    for (const [sessionId, s] of before) {
      if (!after.has(sessionId)) this.emit({ type: 'session.closed', projectId, workerId, sessionId, worktreeId: s.worktreeId })
    }
  }
}
