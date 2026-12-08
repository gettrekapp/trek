// Worker servers (1b): what the app says about a project's workers and the rows on them. Pure: the
// fields come from home's project topic (1a); node --test imports this.
import type { ServerLoad, WorkerEntry, WorkerStatus, WorktreeServer } from '../../../shared/model/types.ts'

export const WORKER_REFUSAL_TEXT = 'Not available on worker servers yet'

/** "3 agents · load 2.1"; just the agents where the server has no load average (Windows); '' with none. */
export function loadLabel(load: ServerLoad | undefined): string {
  if (!load) return ''
  const agents = `${load.runningAgents} agent${load.runningAgents === 1 ? '' : 's'}`
  return load.loadavg1 === null ? agents : `${agents} · load ${load.loadavg1.toFixed(1)}`
}

export function workerStateText(status: Pick<WorkerStatus, 'state' | 'message'> | undefined): string {
  const message = status?.message ? `: ${status.message}` : ''
  switch (status?.state) {
    case 'connected':
      return 'Connected'
    case 'offline':
      return `Offline${message}`
    case 'needs-auth':
      return 'Its token was refused: Re-attach'
    case 'incompatible':
      return `Incompatible${message}`
    default:
      return 'Connecting…'
  }
}

export interface ServerChoice {
  /** `worktree.create`'s `server` */
  value: string
  label: string
  detail: string
  disabled: boolean
}

interface WorkersProject {
  workers?: WorkerEntry[]
  workerStatus?: Record<string, WorkerStatus>
  homeLoad?: ServerLoad
}

/** The New worktree dialog's Server picker; empty (no picker) when the project has no workers. */
export function serverChoices(project: WorkersProject, repoId: string, homeName: string): ServerChoice[] {
  const workers = project.workers ?? []
  if (workers.length === 0) return []
  const choices: ServerChoice[] = [
    { value: 'auto', label: 'Auto', detail: 'the least busy server', disabled: false },
    { value: 'home', label: homeName, detail: loadLabel(project.homeLoad), disabled: false }
  ]
  for (const w of workers) {
    const status = project.workerStatus?.[w.id]
    const why =
      status?.state !== 'connected'
        ? status?.state === 'needs-auth'
          ? 'needs Re-attach'
          : status?.state === 'incompatible'
            ? 'incompatible'
            : status?.state === 'offline'
              ? 'offline'
              : 'connecting'
        : status.unmatchedRepoIds?.includes(repoId)
          ? 'no clone of this repository'
          : null
    const detail = why ?? [loadLabel(status?.load), w.accepting ? '' : 'Auto skips it'].filter((s) => s !== '').join(' · ')
    choices.push({ value: w.id, label: w.name, detail, disabled: why !== null })
  }
  return choices
}

/**
 * The Server picker's value to keep: `value` while it is still offered and enabled, else 'auto'
 * (the picked worker went offline, lost its clone or was detached while the dialog was open).
 */
export function pickedServer(choices: ServerChoice[], value: string): string {
  return choices.some((c) => c.value === value && !c.disabled) ? value : 'auto'
}

export interface RowServer {
  name: string
  offline: boolean
  title: string
}

/** A worktree row's server badge; null on home's own rows. */
export function rowServer(info: { worker?: WorktreeServer; workerOffline?: boolean }): RowServer | null {
  if (!info.worker) return null
  const offline = info.workerOffline === true
  return { name: info.worker.name, offline, title: `On worker server ${info.worker.name}${offline ? ', which is offline' : ''}` }
}

/** A call the home server refused because it names a worker's worktree or session (1a, `details.reason: 'worker'`). */
export function isWorkerRefusal(err: unknown): boolean {
  const details = err && typeof err === 'object' ? (err as { details?: unknown }).details : undefined
  return !!details && typeof details === 'object' && (details as { reason?: unknown }).reason === 'worker'
}

/**
 * Whether a session can take an action now (send, enqueue, close, mark complete…): not exited, this
 * window connected, and its worker server not offline. A worker-offline session keeps its status
 * (it is still running there), so a bare `status !== 'exited'` would offer actions that fail.
 */
export function sessionReachable(meta: { status: string; workerOffline?: string }, windowOffline: boolean): boolean {
  return meta.status !== 'exited' && !windowOffline && meta.workerOffline === undefined
}
