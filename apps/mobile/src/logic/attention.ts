// The home tab (6a): what needs the user across every paired server, newest first. Pure.
import { CAPABILITY, type AttentionEntry } from '../shared.ts'
import { sessionRoute, workflowRunRoute, worktreeRoute, type SessionRoute, type WorkflowRunRoute, type WorktreeRoute } from './routes.ts'

export interface AttentionItem extends AttentionEntry {
  /** The phone's id for the server entry */
  serverId: string
  serverName: string
  /** Unique across servers, for list keys and "already notified" */
  key: string
}

/**
 * An entry's key: unique across servers, and the same for the same entry in a later snapshot. A
 * workflow's decision (no session) is its run and step: a later visit of the same node is a new item.
 */
export function attentionKey(serverId: string, entry: AttentionEntry): string {
  const d = entry.workflowDecision
  const ref = d ? `wf:${d.runId}:${d.step}` : entry.sessionId || `pr:${entry.worktreeId ?? ''}`
  return `${serverId}/${entry.projectId}/${ref}/${entry.since}`
}

/**
 * Whether a server's workflow decisions go on the home tab: false only for a server connected
 * without `workflowRequest`; while a connection is being made again (or before any status), its
 * last entries hold, so a row doesn't flicker on a reconnect. Defensive: a server that sends
 * `workflowDecision` entries advertises `workflowRequest`.
 */
export function takesWorkflowDecisions(st?: { status: string; capabilities?: readonly string[] }): boolean {
  return !(st?.status === 'connected' && !(st.capabilities ?? []).includes(CAPABILITY.workflowRequest))
}

/**
 * Every server's entries, newest first. A workflow's Request decision (W4b) is kept unless its
 * server is known not to take an answer from the phone (`workflowDecisions: false`: connected,
 * without `workflowRequest`).
 */
export function mergeAttention(perServer: { serverId: string; serverName: string; entries: AttentionEntry[]; workflowDecisions?: boolean }[]): AttentionItem[] {
  const items: AttentionItem[] = []
  for (const { serverId, serverName, entries, workflowDecisions } of perServer) {
    for (const entry of entries) {
      if (entry.workflowDecision && workflowDecisions === false) continue
      items.push({ ...entry, serverId, serverName, key: attentionKey(serverId, entry) })
    }
  }
  return items.sort((a, b) => b.since - a.since || a.key.localeCompare(b.key))
}

/** One line for the list and the notification. */
export function attentionText(item: AttentionEntry): string {
  if (item.decision) return `Decision: ${item.decision.question}`
  if (item.workflowDecision) return `Decision: ${item.workflowDecision.question}`
  if (item.pullRequest) return item.pullRequest.text
  if (item.status === 'done') return 'Finished'
  return 'Needs you'
}

/** The row's mark on the home tab: blue for a session that finished, amber for everything that waits on the user. */
export function attentionMark(item: Pick<AttentionEntry, 'decision' | 'pullRequest' | 'status' | 'workflowDecision'>): 'attention' | 'done' {
  return !item.decision && !item.pullRequest && !item.workflowDecision && item.status === 'done' ? 'done' : 'attention'
}

/** The items not seen before (by key), for local notifications. */
export function newItems(items: AttentionItem[], seen: ReadonlySet<string>): AttentionItem[] {
  return items.filter((i) => !seen.has(i.key))
}

/**
 * A local notification for an item. It can show on the lock screen, so a decision's question
 * (an agent's or a workflow's words, possibly about the code) stays out of it: it only says one is
 * waiting. A workflow's decision names its run, which tapping opens.
 */
export function notificationContent(item: AttentionItem): { title: string; body: string; data: NotificationTarget } {
  const title = item.title ? `${item.projectName}: ${item.title}` : item.projectName
  const body = item.decision || item.workflowDecision ? `A decision is waiting in ${item.projectName}` : attentionText(item)
  const data: NotificationTarget = { serverId: item.serverId, projectId: item.projectId }
  if (item.sessionId) data.sessionId = item.sessionId
  if (item.worktreeId) data.worktreeId = item.worktreeId
  if (item.workflowDecision) data.runId = item.workflowDecision.runId
  return { title, body, data }
}

export interface NotificationTarget {
  serverId: string
  projectId: string
  sessionId?: string
  worktreeId?: string
  /** A workflow's decision (W4b): its run */
  runId?: string
}

export type NotificationRoute = SessionRoute | WorktreeRoute | WorkflowRunRoute

/**
 * Where tapping a notification (or a home row) goes: a workflow decision's run, else its session,
 * else its worktree; null for anything else. A home row's item names its run in `workflowDecision`.
 */
export function notificationRoute(data: unknown): NotificationRoute | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  if (!str(d.serverId) || !str(d.projectId)) return null
  const decision = d.workflowDecision && typeof d.workflowDecision === 'object' ? (d.workflowDecision as Record<string, unknown>) : null
  const runId = str(d.runId) ? d.runId : decision && str(decision.runId) ? decision.runId : null
  if (runId) return workflowRunRoute(d.serverId, d.projectId, runId)
  if (str(d.sessionId)) return sessionRoute(d.serverId, d.projectId, d.sessionId)
  if (str(d.worktreeId)) return worktreeRoute(d.serverId, d.projectId, d.worktreeId)
  return null
}

/** "3 min ago" */
export function ago(since: number, now: number): string {
  const s = Math.max(0, Math.round((now - since) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.round(h / 24)} d ago`
}
