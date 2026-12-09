// Worker servers 2c-1: home's view of each worker's sessions changing, from the mirrored snapshots (spec 3.4). What home's
// session manager reports for its own sessions (status, decision, closed), for a workflow run waiting on a worker's
// session. Pure: WorkerHub feeds it its link views on every change; server.ts hands the events to the workflow engine
// only (never the activity feed: plugins, the campsite and the decision recorder hear home's own sessions alone)
import type { Project } from '../../../src/shared/model/types.ts'
import type { OwnershipIndex, WorkerView } from './overlay.ts'
import type { WorkflowEngine } from '../workflows/engine.ts'
import type { TriggerRouter } from '../workflows/triggers.ts'

export type WorkerSessionEvent =
  | { type: 'session.status'; projectId: string; workerId: string; sessionId: string; worktreeId: string; from: string; to: string }
  | { type: 'session.decision'; projectId: string; workerId: string; sessionId: string; worktreeId: string; state: 'asked' | 'answered' | 'dismissed' }
  | { type: 'session.closed'; projectId: string; workerId: string; sessionId: string; worktreeId: string }
  /** Its agent stopped without exiting (the worker's unload, suspend, or restart without resume dropped its pty): as home's own `session.stopped` */
  | { type: 'session.stopped'; projectId: string; workerId: string; sessionId: string; worktreeId: string }
  | { type: 'worker.state'; projectId: string; workerId: string; offline: boolean }
  /** 2c-2a: its link was removed (after a session.closed for each session it had, if any) */
  | { type: 'worker.detached'; projectId: string; workerId: string }
  /** 2c-2b: one of its worktree rows changed (branch, HEAD, dirty, missing, added or gone): Promote waits on it look again */
  | { type: 'worker.rows'; projectId: string; workerId: string }

interface Seen {
  status: string
  decision: boolean
  worktreeId: string
  /** An agent runs it: the raw mirrored session has a pty */
  running: boolean
}

interface WorkerSeen {
  /** Down, or not seen online with a snapshot yet (the engine heard nothing online from this worker) */
  offline: boolean
  /** The last snapshot's sessions while connected; undefined before the first snapshot */
  sessions: Map<string, Seen> | undefined
  /** 2c-2b: the last snapshot's rowsKey while connected; undefined before the first snapshot */
  rows?: string
}

/** 2c-2b: what of a worker's rows a Promote wait cares about, as one string (compared between snapshots) */
function rowsKey(project: Project): string {
  return project.repositories
    .flatMap((r) => r.worktrees.map((w) => `${r.id}/${w.id}:${w.branch ?? ''}:${w.head ?? ''}:${w.dirty === true ? 1 : 0}:${w.missing === true ? 1 : 0}`))
    .join('\n')
}

/** Working and attention: a turn is under way (an answer typed in moves the session there) */
const BUSY = new Set(['working', 'attention'])

/** A worker's sessions; with home's ownership index, only those it gives to this worker (a row the overlay drops for an id clash, or a session id two workers report, is left out) */
function sessionsOf(project: Project, workerId: string, index: OwnershipIndex | undefined): Map<string, Seen> {
  const out = new Map<string, Seen>()
  for (const repo of project.repositories) {
    for (const w of repo.worktrees) for (const s of w.sessions) if (!index || index.sessions.get(s.id) === workerId) out.set(s.id, { status: s.status, decision: s.decision !== undefined, worktreeId: w.id, running: s.ptyId !== undefined })
  }
  return out
}

export class WorkerSessionWatch {
  private readonly emit: (event: WorkerSessionEvent) => void
  private readonly projects = new Map<string, Map<string, WorkerSeen>>()

  constructor(emit: (event: WorkerSessionEvent) => void) {
    this.emit = emit
  }

  /** A project's links as they are now (WorkerHub.changed), with the ownership index of its last publish when there is one */
  seen(projectId: string, views: readonly WorkerView[], index?: OwnershipIndex): void {
    const workers = this.projects.get(projectId) ?? new Map<string, WorkerSeen>()
    this.projects.set(projectId, workers)
    const present = new Set<string>()
    for (const v of views) {
      present.add(v.workerId)
      const prev = workers.get(v.workerId)
      if (v.offline) {
        // Nothing while the link is down: the last snapshot stays the baseline for the reconnect's diff
        if (prev && !prev.offline) this.emit({ type: 'worker.state', projectId, workerId: v.workerId, offline: true })
        workers.set(v.workerId, { offline: true, sessions: prev?.sessions, rows: prev?.rows })
        continue
      }
      if (!v.project) {
        // Connected, no snapshot yet (home just started, or a reconnect): not online for the engine until one arrives
        workers.set(v.workerId, { offline: prev?.offline ?? true, sessions: prev?.sessions, rows: prev?.rows })
        continue
      }
      const now = sessionsOf(v.project, v.workerId, index)
      if (prev?.sessions) this.diff(projectId, v.workerId, prev.sessions, now)
      // 2c-2b: a change while it was away is seen on the reconnect, before online
      const rows = rowsKey(v.project)
      if (prev?.rows !== undefined && prev.rows !== rows) this.emit({ type: 'worker.rows', projectId, workerId: v.workerId })
      workers.set(v.workerId, { offline: false, sessions: now, rows })
      // Online with a snapshot: after offline, or first sight (harmless for runs not on this worker)
      if (!prev || prev.offline) this.emit({ type: 'worker.state', projectId, workerId: v.workerId, offline: false })
    }
    // Detached (its link removed): each session it had is closed for home, then the worker itself goes
    for (const [workerId, prev] of [...workers]) {
      if (present.has(workerId)) continue
      for (const [sessionId, s] of prev.sessions ?? []) this.emit({ type: 'session.closed', projectId, workerId, sessionId, worktreeId: s.worktreeId })
      workers.delete(workerId)
      this.emit({ type: 'worker.detached', projectId, workerId })
    }
    if (workers.size === 0) this.projects.delete(projectId)
  }

  /** Shutdown or a deleted project: dropped without events */
  forget(projectId: string): void {
    this.projects.delete(projectId)
  }

  private diff(projectId: string, workerId: string, before: Map<string, Seen>, after: Map<string, Seen>): void {
    for (const [sessionId, s] of after) {
      const old = before.get(sessionId) ?? { status: 'idle', decision: false, worktreeId: s.worktreeId, running: false }
      const base = { projectId, workerId, sessionId, worktreeId: s.worktreeId }
      // Its pty went without an exit (the worker's stopRecord): stopped, before the status that came with it
      if (old.running && !s.running && s.status !== 'exited') this.emit({ type: 'session.stopped', ...base })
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

/**
 * Hands a watch event to the workflow engine (server.ts). A session event counts only from the worker an active run
 * started that session on: a worker's snapshot can name any id (home's, another worker's), and its say must not settle
 * waits on sessions that aren't its own. `worker.state` goes as it is
 */
export function routeWorkerEvent(engine: Pick<WorkflowEngine, 'workerSessionOwner' | 'onSessionStatus' | 'onSessionDecision' | 'onWorkerState' | 'onWorkerRows' | 'onWorkerDetached'>, e: WorkerSessionEvent): void {
  if (e.type === 'worker.state') return engine.onWorkerState(e.projectId, e.workerId, e.offline)
  // 2c-2b: Promote waits on its main checkout look again; queue waits on a detached worker fail
  if (e.type === 'worker.rows') return engine.onWorkerRows(e.projectId, e.workerId)
  if (e.type === 'worker.detached') return engine.onWorkerDetached(e.projectId, e.workerId)
  if (engine.workerSessionOwner(e.projectId, e.sessionId) !== e.workerId) return
  if (e.type === 'session.status') engine.onSessionStatus(e.projectId, e.sessionId, e.to)
  else if (e.type === 'session.closed' || e.type === 'session.stopped') engine.onSessionStatus(e.projectId, e.sessionId, 'exited')
  else if (e.type === 'session.decision' && e.state !== 'asked') engine.onSessionDecision(e.projectId, e.sessionId, e.state)
}

/**
 * 2c-2a: hands a watch event to the trigger router (server.ts): held trigger events start when their worker is back, and
 * are dropped when their row goes (a detached worker's sessions are closed for home first; one with none still detaches)
 */
export function workerTriggerEvent(triggers: Pick<TriggerRouter, 'onWorkerState' | 'pruneHeld'> | undefined, e: WorkerSessionEvent): void {
  if (!triggers) return
  if (e.type === 'worker.state') triggers.onWorkerState(e.projectId, e.workerId, e.offline)
  else if (e.type === 'session.closed' || e.type === 'worker.detached') triggers.pruneHeld(e.projectId)
}
