// Worker servers (1b): what the app says about a project's workers and the rows on them. Pure: the
// fields come from home's project topic (1a); node --test imports this.
import type { ServerLoad, WorkerEntry, WorkerStatus, WorktreeServer } from '../../../shared/model/types.ts'
import type { AppServerLink } from '../../../shared/types.ts'
import { allLabels, missing, parseRequires, type ServerLabels } from '../../../shared/serverLabels.ts'
import { WEB_ENTRY_ID, sameServerUrl } from '../../../shared/appServerRules.ts'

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
  homeLabels?: ServerLabels
}

/** The New worktree dialog's Server picker; empty (no picker) when the project has no workers. */
export function serverChoices(project: WorkersProject, repoId: string, homeName: string, requires: readonly string[] = []): ServerChoice[] {
  const workers = project.workers ?? []
  const reqs = parseRequires(requires).requires ?? []
  if (workers.length === 0 && reqs.length === 0) return []
  const lacks = (labels: ServerLabels | undefined): string | null => {
    const m = missing(allLabels(labels), reqs)
    return m.length ? m.map((x) => `no ${x}`).join(', ') : null
  }
  // Home's labels not loaded yet: unknown, not missing (the server decides)
  const homeLacks = project.homeLabels === undefined ? null : lacks(project.homeLabels)
  const choices: ServerChoice[] = [
    { value: 'auto', label: 'Auto', detail: reqs.length ? `a server with ${reqs.map((r) => r.text).join(', ')}` : 'the least busy server', disabled: false },
    { value: 'home', label: homeName, detail: homeLacks ?? loadLabel(project.homeLoad), disabled: homeLacks !== null }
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
    const labelWhy = why === null ? lacks(status?.labels) : null
    const detail = why ?? labelWhy ?? [loadLabel(status?.load), w.accepting ? '' : 'Auto skips it'].filter((s) => s !== '').join(' · ')
    choices.push({ value: w.id, label: w.name, detail, disabled: why !== null || labelWhy !== null })
  }
  // Auto with nothing left to pick: disabled (Create shows why)
  if (reqs.length > 0 && choices.slice(1).every((c) => c.disabled || (c.value !== 'home' && !workers.find((w) => w.id === c.value)?.accepting))) choices[0].disabled = true
  return choices
}

/**
 * Why Auto has nowhere to go (the dialog's "No server has …" line): each greyed-out server with its
 * reason, then each matching worker Auto skips because it isn't accepting new worktrees.
 */
export function autoBlockedReasons(choices: readonly ServerChoice[], workers: readonly WorkerEntry[]): string[] {
  return choices.slice(1).flatMap((c) => {
    if (c.disabled) return [`${c.label}: ${c.detail}`]
    const w = workers.find((x) => x.id === c.value)
    return w && !w.accepting ? [`${c.label}: not accepting new worktrees (pick it by name)`] : []
  })
}

/**
 * The Server picker's value to keep: `value` while it is still offered and enabled, else 'auto'
 * (the picked worker went offline, lost its clone or was detached while the dialog was open).
 */
export function pickedServer(choices: ServerChoice[], value: string): string {
  return choices.some((c) => c.value === value && !c.disabled) ? value : 'auto'
}

/**
 * 2c-2a: worktree.create's target from the Add Worktree picker: `server` when the picker is shown (a project with
 * workers, or labels typed), `requires` when labels are typed. Both the new-branch and the pull-request paths send it
 */
export function createTarget(choices: readonly ServerChoice[], picked: string, requires: readonly string[]): { server?: string; requires?: string[] } {
  return { ...(choices.length > 0 ? { server: picked } : {}), ...(requires.length > 0 ? { requires: [...requires] } : {}) }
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

/**
 * The status a session's dots show (the sidebar row, its hover card, the session tab): 'idle' while
 * its worker server is offline. It keeps its last status there (it may still run on the worker),
 * but nothing here is running or waiting on the user until the worker is back.
 */
export function shownStatus<S extends string>(meta: { status: S; workerOffline?: string }): S | 'idle'
export function shownStatus<S extends string>(meta: { status: S; workerOffline?: string } | undefined): S | 'idle' | undefined
export function shownStatus<S extends string>(meta: { status: S; workerOffline?: string } | undefined): S | 'idle' | undefined {
  if (!meta) return undefined
  return meta.workerOffline !== undefined ? 'idle' : meta.status
}

/**
 * Whether this window can attach (or re-attach) worker servers: the app can, its main holding a
 * connection to each server; the web client can't (a page has one server, and no token for another).
 */
export function canAttachWorkers(ownEntryId: string): boolean {
  return ownEntryId !== WEB_ENTRY_ID
}

export interface WorkerCandidate {
  id: string
  name: string
  url: string
  disabled: boolean
  /** Why it can't be picked; '' when it can */
  reason: string
}

/**
 * The app servers the Add worker dialog lists: all but the window's own entry, pickable when main is
 * connected to it and it has the `worker` capability. Re-attaching offers only the entry at the
 * worker's saved address (main refuses any other). Main checks again: this is for display.
 */
export function workerCandidates(
  servers: readonly AppServerLink[] | null,
  ownEntryId: string,
  mode: { kind: 'add' } | { kind: 'reattach'; workerUrl: string }
): WorkerCandidate[] {
  return (servers ?? [])
    .filter((s) => s.id !== ownEntryId)
    .map((s) => {
      const reason =
        mode.kind === 'reattach' && !sameServerUrl(s.url, mode.workerUrl)
          ? `not at ${mode.workerUrl}`
          : s.status !== 'connected'
            ? 'not connected'
            : !s.capabilities?.includes('worker')
              ? 'too old to be a worker'
              : ''
      return { id: s.id, name: s.serverName || s.name, url: s.url, disabled: reason !== '', reason }
    })
}

/**
 * The worktree ids (`idOf`, e.g. the legacy instance id) of rows on a worker server that is offline:
 * home can't reach them, so Unload all leaves them out.
 */
export function offlineWorkerIds<R extends { workerOffline?: boolean }>(rows: Iterable<R>, idOf: (row: R) => string | undefined): Set<string> {
  const out = new Set<string>()
  for (const row of rows) {
    if (row.workerOffline !== true) continue
    const id = idOf(row)
    if (id !== undefined) out.add(id)
  }
  return out
}
