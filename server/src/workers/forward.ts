// Worker servers: which wire calls go to a worker (spec section 4), and how their params change.
// Pure: WorkerHub.route looks up home's own state first and does the forwarding.
import { codedError, type Outcome } from '../errors.ts'
import type { OwnershipIndex } from './overlay.ts'
import { decodePtyId } from './ptyIds.ts'
import { TEARDOWN_REQUEST_TIMEOUT_MS } from '../../../src/shared/teardown.ts'
import { allLabels, parseRequires, type ServerLabels } from '../../../src/shared/serverLabels.ts'
import { placeWithLabels } from './placement.ts'

/** Forwarded when the worktree or session they name is a worker's (pty.* has its own relay). */
export const FORWARDED: ReadonlySet<string> = new Set([
  'worktree.remove',
  'worktree.teardownPlan',
  'worktree.load',
  'worktree.unload',
  'worktree.pull',
  'worktree.push',
  'worktree.changes',
  'worktree.diff',
  'worktree.commits',
  'worktree.dirty',
  'worktree.exec',
  'worktree.execCancel',
  // 2c-2b: a worker's dev stacks and its promote run on the worker (workerStacks, workerPromote)
  'worktree.promote',
  'stack.status',
  'stack.up',
  'stack.down',
  'stack.destroy',
  'stack.log',
  'session.start',
  'session.restart',
  'session.close',
  'session.rename',
  'session.sendPrompt',
  'session.enqueue',
  'session.setQueue',
  'session.dequeue',
  'session.markComplete',
  'session.seen',
  'session.dismissDecision',
  'session.requestDecision',
  'review.add',
  'review.edit',
  'review.remove',
  'review.clear',
  'review.send'
])

/** worktree.create on a worker may fetch first: a slow fetch must not time the call out. */
export const CREATE_TIMEOUT_MS = 7 * 60_000
/** worktree.pull / worktree.push on a worker: the network, so longer than the SDK's minute */
export const GIT_SYNC_TIMEOUT_MS = 3 * 60_000
/** 2c-2a: the longest `worktree.exec` (Run command's own maximum, 120 minutes) */
export const EXEC_MAX_MS = 120 * 60_000
/** 2c-2a: home waits this much past a `worktree.exec`'s own timeout for the worker's answer */
export const EXEC_GRACE_MS = 30_000

/**
 * 2c-2a / 2c-2b: forwarded only for home's own callers (WorkerHub.routeInternal): the workflow env's Run command, Start
 * stack's slot count and Promote's main checkout check. A client's wire call naming a worker is refused: home's link
 * token would run any client's command on the worker
 */
export const INTERNAL_ONLY: ReadonlySet<string> = new Set(['worktree.exec', 'worktree.execCancel', 'stack.usageInternal', 'worktree.primaryFree'])

/** 2c-2b: routed by their `server` param (absent or 'home': home), not by a worktree */
export const SERVER_ROUTED: ReadonlySet<string> = new Set(['worktree.demote', 'worktree.primaryFree', 'stack.usageInternal'])

const RUN_COMMANDS = { capability: 'worktreeExec', what: 'run commands' } as const
const RUN_STACKS = { capability: 'workerStacks', what: 'run stacks' } as const
const PROMOTE = { capability: 'workerPromote', what: 'promote' } as const

/** 2c-2b: the worker capability a forwarded method needs, and the words of "<name> needs an update to <what>" */
export const WORKER_NEEDS: Readonly<Record<string, { capability: string; what: string }>> = {
  'worktree.exec': RUN_COMMANDS,
  'worktree.execCancel': RUN_COMMANDS,
  'stack.status': RUN_STACKS,
  'stack.up': RUN_STACKS,
  'stack.down': RUN_STACKS,
  'stack.destroy': RUN_STACKS,
  'stack.log': RUN_STACKS,
  'stack.usageInternal': RUN_STACKS,
  'worktree.promote': PROMOTE,
  'worktree.demote': PROMOTE,
  'worktree.primaryFree': PROMOTE
}

/** 2c-2b: stack.sh down / destroy on a worker: it first waits up to a minute for a running `up` to exit */
export const STACK_STOP_TIMEOUT_MS = 5 * 60_000

/**
 * 2c-2b: where a SERVER_ROUTED call goes: undefined (home: `server` absent or 'home', or not such a method; a
 * non-string `server` too, so home's handler answers BAD_REQUEST through optionalHomeServer), a saved worker
 * (`workerIds`, the project's entries), or `missing`
 */
export function classifyServer(
  method: string,
  params: Record<string, unknown>,
  workerIds: readonly string[]
): { kind: 'forward'; workerId: string } | { kind: 'missing'; server: string } | undefined {
  if (!SERVER_ROUTED.has(method)) return undefined
  const server = params.server
  if (typeof server !== 'string' || server === 'home') return undefined
  return workerIds.includes(server) ? { kind: 'forward', workerId: server } : { kind: 'missing', server }
}

/** 2c-2a: how long home waits for a worktree.exec: its own timeout (bounded by EXEC_MAX_MS) and EXEC_GRACE_MS */
function execWaitMs(timeoutMs: unknown): number {
  const own = Number.isInteger(timeoutMs) && (timeoutMs as number) >= 1 ? Math.min(timeoutMs as number, EXEC_MAX_MS) : EXEC_MAX_MS
  return own + EXEC_GRACE_MS
}

/** The timeout of a call forwarded to a worker; undefined: the SDK's default (60 s). */
export function forwardTimeoutMs(method: string, params: Record<string, unknown>): number | undefined {
  if (method === 'worktree.exec') return execWaitMs(params.timeoutMs)
  if (method === 'worktree.create') return CREATE_TIMEOUT_MS
  if (method === 'worktree.remove' && Array.isArray(params.teardown) && params.teardown.length > 0) return TEARDOWN_REQUEST_TIMEOUT_MS
  if (method === 'worktree.pull' || method === 'worktree.push') return GIT_SYNC_TIMEOUT_MS
  // 2c-2b: a promote or demote on a worker may tear down and move sessions: as long as a client's own teardown request
  if ((method === 'worktree.promote' || method === 'worktree.demote') && params.dryRun !== true) return TEARDOWN_REQUEST_TIMEOUT_MS
  if (method === 'stack.down' || method === 'stack.destroy') return STACK_STOP_TIMEOUT_MS
  return undefined
}

/** How long a forwarded call waits for home's mirror to reach the worker's response rev */
export const REV_WAIT_MS = 10_000

/**
 * 2c-1: methods home answers even when they name a worker's worktree: a workflow run stays on home, and its steps
 * reach the worker through the hub
 */
export const HOME_ANSWERED: ReadonlySet<string> = new Set(['workflow.run'])

export type Route =
  | { kind: 'forward'; workerId: string }
  | { kind: 'pty'; workerId: string; ptyId: string }
  | { kind: 'refuse' }
  | { kind: 'missing' }
  | undefined

/**
 * Where a call goes: undefined is home. Worker ids in `index` are trusted as distinct from home's;
 * the caller (WorkerHub.route) sends a call naming one of home's own worktrees or sessions home first.
 */
export function classify(method: string, params: unknown, index: OwnershipIndex | undefined, workerByIndex: (i: number) => string | undefined): Route {
  if (!params || typeof params !== 'object') return undefined
  const p = params as Record<string, unknown>
  if (method.startsWith('pty.') && typeof p.ptyId === 'string') {
    const decoded = decodePtyId(p.ptyId)
    if (!decoded) return undefined
    const workerId = workerByIndex(decoded.index)
    return workerId ? { kind: 'pty', workerId, ptyId: decoded.ptyId } : { kind: 'missing' }
  }
  if (!index) return undefined
  if (HOME_ANSWERED.has(method)) return undefined
  const owner =
    (typeof p.worktreeId === 'string' ? index.worktrees.get(p.worktreeId)?.workerId : undefined) ??
    (typeof p.sessionId === 'string' ? index.sessions.get(p.sessionId) : undefined)
  if (!owner) return undefined
  return FORWARDED.has(method) ? { kind: 'forward', workerId: owner } : { kind: 'refuse' }
}

/** The params for the worker: its project id, and its repo id for a home repo id. */
export function rewriteParams(params: Record<string, unknown>, workerProjectId: string, repoMap: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params, projectId: workerProjectId }
  if (typeof params.repoId === 'string' && Object.hasOwn(repoMap, params.repoId)) out.repoId = repoMap[params.repoId]
  return out
}

/** BAD_REQUEST with reason `worker`: the call names a worker's worktree, session or pty and is not forwarded (yet). */
export function refusal(what: string): Outcome {
  return { ok: false, error: { code: 'BAD_REQUEST', message: `not available on worker servers yet: ${what}`, details: { reason: 'worker' } } }
}

/**
 * home answered a `worktree.create` that named a `server` itself (explicit 'home', or Auto
 * picking home), or had `requires` (Auto: server labels L): its result says so. Without either
 * (an older client) it is unchanged.
 */
export function homeCreateAnswer(method: string, params: unknown, routed: boolean, outcome: Outcome): Outcome {
  if (method !== 'worktree.create' || routed || !outcome.ok) return outcome
  if (!params || typeof params !== 'object') return outcome
  const { server, requires } = params as { server?: unknown; requires?: unknown }
  if (server === undefined && !(Array.isArray(requires) && requires.length > 0)) return outcome
  if (!outcome.result || typeof outcome.result !== 'object') return outcome
  return { ok: true, result: { ...(outcome.result as object), server: 'home' } }
}

const BAD_SERVER: Outcome = { ok: false, error: { code: 'BAD_REQUEST', message: "server must be 'auto', 'home' or a worker id" } }

/** `worktree.create`'s `server` must be a string when given. */
export function badServer(params: Record<string, unknown>): Outcome | undefined {
  return params.server !== undefined && typeof params.server !== 'string' ? BAD_SERVER : undefined
}

/**
 * 2c-2b: a handler's `server` param (worktree.demote, worktree.primaryFree, stack.usage): absent and 'home' are this
 * server; a worker id reaching a handler means no hub routed it (this server has no such worker): NOT_FOUND
 */
export function optionalHomeServer(value: unknown): void {
  if (value === undefined || value === 'home') return
  if (typeof value !== 'string') throw codedError('BAD_REQUEST', "server must be 'home' or a worker id")
  throw codedError('NOT_FOUND', `no worker ${value} in this project`)
}

/**
 * A server with no worker hub (no serverId) has no workers: a `worktree.create` naming one is
 * NOT_FOUND; 'auto' and 'home' are home's (undefined: dispatch as usual). With `requires` (server
 * labels L), home must have them (`labels`, this server's); before its first detection pass has
 * ended (`labelsReady` false) it is left out as 'still detecting labels'.
 */
export function createWithoutHub(method: string, params: unknown, labels?: ServerLabels, labelsReady = true): Outcome | undefined {
  if (method !== 'worktree.create' || !params || typeof params !== 'object') return undefined
  const p = params as Record<string, unknown>
  const bad = badServer(p)
  if (bad) return bad
  if (p.server !== undefined && p.server !== 'auto' && p.server !== 'home') return { ok: false, error: { code: 'NOT_FOUND', message: `no worker ${String(p.server)} in this project` } }
  if (p.requires === undefined) return undefined
  const parsed = parseRequires(p.requires)
  if (parsed.error !== undefined) return { ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }
  if (parsed.requires.length === 0) return undefined
  const home = { id: 'home', name: 'home', labels: allLabels(labels), eligible: labelsReady, ...(labelsReady ? {} : { why: 'still detecting labels' }) }
  const placed = placeWithLabels([home], parsed.requires)
  return placed.error === undefined ? undefined : { ok: false, error: { code: 'NO_MATCHING_SERVER', message: placed.error, details: { missing: placed.missing } } }
}
