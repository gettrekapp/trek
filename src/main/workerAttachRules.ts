// Worker servers (1b): whether an app server may be attached as a worker of this window's project.
// Pure, so node --test covers it; appServers.ts calls it with main's own links.
import { isLoopbackUrl } from '../shared/appServerRules.ts'

export interface AttachSide {
  url: string
  connected: boolean
  capabilities: readonly string[]
  serverId?: string
}

/** null when it may be attached; else the reason, for the dialog. */
export function workerAttachProblem({ home, worker }: { home: AttachSide; worker: AttachSide }): string | null {
  if (!home.connected) return "Not connected to this window's server"
  if (!worker.connected) return 'Not connected to that server'
  if (!home.capabilities.includes('worker')) return "This window's server is too old for worker servers: update it first"
  if (!worker.capabilities.includes('worker')) return 'That server is too old to be a worker: update it first'
  if (worker.serverId !== undefined && worker.serverId === home.serverId) return "That is this window's own server"
  // Home connects to the URL this app uses: a loopback one only reaches the worker from the same machine.
  if (isLoopbackUrl(worker.url) && !isLoopbackUrl(home.url)) return "That server is at a loopback address (localhost or 127.0.0.1), which this window's server can't reach"
  return null
}

/**
 * A window may only attach workers to the project it shows, on the server entry it shows it from,
 * and never that same entry as its own worker. `target` is main's record of the window (null: empty window).
 */
export function windowAttachProblem(
  target: { serverEntryId: string; projectId: string } | null,
  homeEntryId: string,
  projectId: string,
  workerEntryId: string
): string | null {
  if (!target) return 'This window has no project open'
  if (target.serverEntryId !== homeEntryId) return "That is not this window's server"
  if (target.projectId !== projectId) return "That is not this window's project"
  if (workerEntryId === homeEntryId) return "That is this window's own server"
  return null
}

/** An error message on its way to a window, with every copy of `secret` taken out. */
export function scrubSecret(message: string, secret: string): string {
  return secret === '' ? message : message.split(secret).join('[token]')
}
