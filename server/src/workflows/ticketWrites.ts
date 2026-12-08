// Workflows W3b/W5: the writes and reads a workflow's steps make outside Trek (a ticket's status, a
// pull request comment; W5: a ticket's details, a pull request's state), through the project's
// ticket and PR providers. Core names no tracker or host: it picks the provider that owns the ticket
// id or the link, and turns a provider's failure into a step error's text. Shared by the workflow env
// (env.ts) and `workflow.ticketStatuses`.
import type { TicketSearchProvider, TicketStatuses } from '../../../src/shared/model/workflows.ts'
import type { TicketAssigneeTarget, TicketDetails, TicketWriter } from '../../../src/shared/plugins/server.ts'
import { prOwner, safeParse } from '../../../src/shared/plugins/pullRequests.ts'
import { ticketOwner, ticketView } from '../../../src/shared/tickets.ts'
import { prRemote, ticketRead, type PrRemote, type TicketRead } from '../../../src/shared/workflows/reads.ts'
import type { V2Context } from '../v2.ts'

export type WritesContext = Pick<V2Context, 'projects' | 'plugins'>

/** `workflow.ticketStatuses`' reason when no ticket tracker is on in the project */
export const NO_TICKET_PROVIDER = 'no ticket provider is on'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code

/** A plugin's name for messages ('Linear'); its id when the registry has no name for it */
const nameOf = (ctx: WritesContext, pluginId: string): string => ctx.plugins?.pluginName(pluginId) ?? pluginId

/** The codes whose message the plugin words as the step's final text (no key, no such thing, not signed in) */
const FINAL_CODES = new Set(['NOT_CONFIGURED', 'NOT_FOUND', 'NOT_SIGNED_IN'])

/**
 * A provider's failure as a step error's text: its own words for NOT_CONFIGURED, NOT_FOUND and
 * NOT_SIGNED_IN; else `<label>: <message>`, the label once: not added when the message already
 * starts with the plugin's name ("Linear: …", "Linear rejected the API key").
 */
export function writeFailure(err: unknown, label: string): string {
  const message = messageOf(err)
  if (FINAL_CODES.has(String(codeOf(err)))) return message
  const named = message === label || message.startsWith(`${label}: `) || message.startsWith(`${label} `)
  return named ? message : `${label}: ${message}`
}

/** The writer of a ticket provider on in the project (the plugin's own: same id) */
const writerOf = (ctx: WritesContext, projectId: string, providerId: string): TicketWriter | undefined =>
  (ctx.plugins?.ticketWriters(projectId) ?? []).find((w) => w.id === providerId)

/**
 * The status names a Set ticket status step can pick: the first ticket provider on in the project
 * (registration order) whose writer lists statuses. Never rejects for the provider (unless cancelled): its failure is the
 * `unsupported` reason. NOT_FOUND for an unknown project.
 */
export async function ticketStatuses(ctx: WritesContext, projectId: string, signal?: AbortSignal): Promise<TicketStatuses> {
  ctx.projects.require(projectId)
  const providers = ctx.plugins?.ticketProviders(projectId) ?? []
  if (providers.length === 0) return { unsupported: NO_TICKET_PROVIDER }
  for (const provider of providers) {
    const writer = writerOf(ctx, projectId, provider.id)
    const list = writer?.listStatuses
    if (!writer || typeof list !== 'function') continue
    const label = nameOf(ctx, provider.id)
    try {
      return { provider: label, statuses: await list.call(writer, signal) }
    } catch (err) {
      if (signal?.aborted) throw err // a cancel stays a cancel
      return { unsupported: writeFailure(err, label) }
    }
  }
  return { unsupported: `${nameOf(ctx, providers[0].id)} can't set statuses yet` }
}

/** W7c: the ticket providers on in the project, and whether each can search (its writer has `search`) */
export function ticketSearchProviders(ctx: WritesContext, projectId: string): TicketSearchProvider[] {
  const writers = ctx.plugins?.ticketWriters(projectId) ?? []
  return (ctx.plugins?.ticketProviders(projectId) ?? []).map((p) => ({
    id: p.id,
    name: nameOf(ctx, p.id),
    canSearch: typeof writers.find((w) => w.id === p.id)?.search === 'function'
  }))
}

/** Sets the ticket's status by name through its provider's writer; rejects with the step error's text */
export async function setTicketStatus(
  ctx: WritesContext,
  projectId: string,
  ticketId: string,
  status: string,
  signal?: AbortSignal
): Promise<{ previous: string; status: string; changed: boolean }> {
  // The first owning provider decides, as the ticket chip does, even if a later owner has a writer (an owns() that throws owns nothing)
  const provider = ticketOwner(ctx.plugins?.ticketProviders(projectId) ?? [], ticketId)
  if (!provider) throw new Error(`no ticket provider knows ${ticketId}`)
  const label = nameOf(ctx, provider.id)
  const writer = writerOf(ctx, projectId, provider.id)
  const set = writer?.setStatus
  if (!writer || typeof set !== 'function') throw new Error(`${label} can't set statuses yet`)
  let r: Awaited<ReturnType<NonNullable<TicketWriter['setStatus']>>>
  try {
    r = await set.call(writer, ticketId, status, signal)
  } catch (err) {
    if (signal?.aborted) throw err // a cancel stays a cancel
    throw new Error(writeFailure(err, label))
  }
  return {
    previous: typeof r?.previous === 'string' ? r.previous : '',
    status: typeof r?.status === 'string' && r.status !== '' ? r.status : status,
    changed: r?.changed === true
  }
}

/** Sets the ticket's assignee (me, nobody or a person) through its provider's writer; rejects with the step error's text */
export async function setTicketAssignee(
  ctx: WritesContext,
  projectId: string,
  ticketId: string,
  to: TicketAssigneeTarget,
  signal?: AbortSignal
): Promise<{ previous: string; assignee: string; changed: boolean }> {
  // The first owning provider decides, as for Set ticket status
  const provider = ticketOwner(ctx.plugins?.ticketProviders(projectId) ?? [], ticketId)
  if (!provider) throw new Error(`no ticket provider knows ${ticketId}`)
  const label = nameOf(ctx, provider.id)
  const writer = writerOf(ctx, projectId, provider.id)
  const set = writer?.setAssignee
  if (!writer || typeof set !== 'function') throw new Error(`${label} can't set assignees yet`)
  let r: Awaited<ReturnType<NonNullable<TicketWriter['setAssignee']>>>
  try {
    r = await set.call(writer, ticketId, to, signal)
  } catch (err) {
    if (signal?.aborted) throw err // a cancel stays a cancel
    throw new Error(writeFailure(err, label))
  }
  const previous = typeof r?.previous === 'string' ? r.previous : ''
  return { previous, assignee: typeof r?.assignee === 'string' ? r.assignee : '', changed: r?.changed === true }
}

/** Posts `body` on the pull request at `url` through the PR provider that owns it; rejects with the step error's text */
export async function commentOnPr(ctx: WritesContext, projectId: string, url: string, body: string, signal?: AbortSignal): Promise<{ url?: string }> {
  const owner = prOwner(ctx.plugins?.prProviders(projectId) ?? [], url)
  const pr = owner ? safeParse(owner, url) : null
  if (!owner || !pr) throw new Error(`no pull request provider knows ${url}`)
  const label = nameOf(ctx, owner.id)
  const comment = owner.comment
  if (typeof comment !== 'function') throw new Error(`${label} can't comment on pull requests`)
  let r: { url?: string } | undefined
  try {
    r = await comment.call(owner, pr, body, signal)
  } catch (err) {
    if (signal?.aborted) throw err // a cancel stays a cancel
    throw new Error(writeFailure(err, label))
  }
  return typeof r?.url === 'string' && r.url !== '' ? { url: r.url } : {}
}

/** W5: how long a step waits for its ticket or PR read */
export const READ_TIMEOUT_MS = 15_000

class ReadTimedOut extends Error {
  constructor() {
    super('timed out')
  }
}

/**
 * `work` with its own signal: aborted with `outer` (rejecting with its reason), or after `ms` (rejecting
 * with ReadTimedOut, message 'timed out'), even when `work` ignores its signal. The timer and listeners never outlive the call.
 * W6a: the Speak step's speech too.
 */
export async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
  outer?.throwIfAborted()
  const c = new AbortController()
  const onAbort = (): void => c.abort(outer?.reason)
  outer?.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const e = new ReadTimedOut()
      c.abort(e)
      reject(e)
    }, ms)
  })
  const cancelled = new Promise<never>((_, reject) => c.signal.addEventListener('abort', () => reject(c.signal.reason), { once: true }))
  try {
    return await Promise.race([work(c.signal), timedOut, cancelled])
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
  }
}

/** The ticket's link by its owning tracker's link form (as set_worktree_ticket shows it); null for an unknown project or no link */
export function ticketLinkOf(ctx: WritesContext, projectId: string, ticketId: string): string | null {
  let project
  try {
    project = ctx.projects.require(projectId)
  } catch {
    return null
  }
  return ticketView(ctx.plugins?.ticketProviders(projectId) ?? [], project.settings as Record<string, unknown>, ticketId).url
}

/** W5: the ticket's details through the provider that owns its id (as setTicketStatus picks it), with Read ticket's url, branchName, pullRequests, prCount and pr always there; rejects with the step error's text */
export async function readTicket(ctx: WritesContext, projectId: string, ticketId: string, signal?: AbortSignal, timeoutMs = READ_TIMEOUT_MS): Promise<TicketRead> {
  const provider = ticketOwner(ctx.plugins?.ticketProviders(projectId) ?? [], ticketId)
  if (!provider) throw new Error(`no ticket provider knows ${ticketId}`)
  const label = nameOf(ctx, provider.id)
  const writer = writerOf(ctx, projectId, provider.id)
  const read = writer?.detailsOf
  if (!writer || typeof read !== 'function') throw new Error(`${label} can't read tickets yet`)
  let answer: Record<string, TicketDetails> | undefined
  try {
    answer = await withTimeout((s) => read.call(writer, [ticketId], s), timeoutMs, signal)
  } catch (err) {
    if (signal?.aborted) throw err // a cancel stays a cancel
    throw new Error(`Couldn't read ${ticketId}: ${err instanceof ReadTimedOut ? 'timed out' : writeFailure(err, label)}`)
  }
  const found = answer && Object.hasOwn(answer, ticketId) ? answer[ticketId] : undefined
  if (!found) throw new Error(`Couldn't read ${ticketId}: ${label} can't see it`)
  // The link falls back to the provider's link form when the plugin gives none
  return ticketRead(found, ticketLinkOf(ctx, projectId, ticketId))
}

/** W5: the PR as `pr.*` reads it, through the provider that owns the link; rejects with the step error's text */
export async function readPr(ctx: WritesContext, projectId: string, url: string, signal?: AbortSignal, timeoutMs = READ_TIMEOUT_MS): Promise<PrRemote> {
  const owner = prOwner(ctx.plugins?.prProviders(projectId) ?? [], url)
  const pr = owner ? safeParse(owner, url) : null
  if (!owner || !pr) throw new Error(`no pull request provider knows ${url}`)
  const label = nameOf(ctx, owner.id)
  try {
    return prRemote(await withTimeout((s) => owner.read(pr, s), timeoutMs, signal))
  } catch (err) {
    if (signal?.aborted) throw err // a cancel stays a cancel
    throw new Error(`Couldn't read PR ${pr.label}: ${err instanceof ReadTimedOut ? 'timed out' : writeFailure(err, label)}`)
  }
}
