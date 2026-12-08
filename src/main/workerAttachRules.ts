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

/** Whether two server URLs name the same address (URL-normalised); false when either does not parse. */
export function sameServerUrl(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).href === new URL(b.trim()).href
  } catch {
    return false
  }
}

/** Codes after which home may have taken the worker without answering. */
const MAYBE_DONE = new Set(['TIMEOUT', 'NOT_CONNECTED'])

export interface HandOverDeps<T> {
  /** The worker entry's name, for the message naming the token to revoke */
  workerName: string
  /** The window check again (null: still fine), run after the mint and right before home is called */
  windowProblem: () => string | null
  /** `server.mintWorkerToken` on the worker */
  mint: () => Promise<{ token: unknown; name: unknown }>
  /** The call to home carrying the token */
  home: (token: string) => Promise<T>
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Mints on the worker, then hands the token to home. Every failure is a plain Error (no code, no
 * details) whose message has no copy of the token; once a token exists, the message names it for
 * `trek-server token revoke` on the worker, since nothing revokes it over the wire.
 */
async function handOver<T>(deps: HandOverDeps<T>): Promise<T> {
  let minted: { token: unknown; name: unknown }
  try {
    minted = await deps.mint()
  } catch (err) {
    throw new Error(`That server did not make a worker token: ${messageOf(err)}`)
  }
  const token = minted?.token
  if (typeof token !== 'string' || token === '') throw new Error('That server did not make a worker token: its answer had none')
  const name = typeof minted.name === 'string' && minted.name !== '' ? minted.name : '(unnamed)'
  const left = `A token named ${name} was made on ${deps.workerName}; remove it there with \`trek-server token revoke ${name}\`.`
  const refused = deps.windowProblem()
  if (refused) throw new Error(`${scrubSecret(refused, token)}. ${left}`)
  try {
    return await deps.home(token)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    const maybe = typeof code === 'string' && MAYBE_DONE.has(code) ? ' The attach may have gone through: check Settings → Servers before trying again.' : ''
    throw new Error(`This window's server did not take the worker: ${scrubSecret(messageOf(err), token)}. ${left}${maybe}`)
  }
}

/** Attach: the window gets exactly `{workerId}`, nothing else of home's answer. */
export async function attachFlow(deps: HandOverDeps<{ workerId: string }>): Promise<{ workerId: string }> {
  const { workerId } = await handOver(deps)
  return { workerId }
}

/** Re-attach: nothing comes back. */
export async function reattachFlow(deps: HandOverDeps<unknown>): Promise<void> {
  await handOver(deps)
}
