// The decisions behind main's attention notifications, pure: whether a new
// entry gets an OS notification, its text, whether to play the alert sound,
// and what dismissing an entry asks the server. notifications.ts carries them out.
import type { AttentionKind } from './attention.ts'
import type { AttentionItem, SessionSelect } from '../shared/types.ts'
import { runInViewId } from '../shared/workflowAttention.ts'
import { attentionPlace } from '../shared/attentionPlace.ts'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../shared/appSettings.ts'

/** The focused window, as far as attention cares: the server project it shows, and the session in view there. */
export interface FocusedWindow {
  /** null: an empty window */
  target: { serverEntryId: string; projectId: string } | null
  /** The sessions the window reports in view: the selected worktree's shown tab, and the open Global panel's */
  viewing: readonly string[]
}

/**
 * For a server session: `done` is not notified while the session's project
 * window has focus; attention and a decision are not notified while that
 * session is in view in the focused window. No window focused (another
 * app is frontmost), or another window focused: notified. Nothing is notified
 * while the app-wide "Show notifications" switch is off (`showNotifications`);
 * the bell and the alert sound do not follow it. A pull request notice (5c-1)
 * has no session, so it is notified as attention is for a session not in view. A workflow
 * decision (W2b) has none either: it is left out while its run is on screen (`run:<runId>` in view).
 */
export function shouldNotify(
  kind: AttentionKind,
  item: AttentionItem,
  focused: FocusedWindow | null,
  settings: Pick<AppSettings, 'showNotifications'> = DEFAULT_APP_SETTINGS
): boolean {
  if (!settings.showNotifications) return false
  if (!focused?.target) return true
  const { target } = focused
  if (target.serverEntryId !== item.serverEntryId || target.projectId !== item.projectId) return true
  // A workflow decision (W2b): left out only while its run is open on screen in its own focused window
  if (item.workflowDecision) return !focused.viewing.includes(runInViewId(item.workflowDecision.runId))
  if (kind === 'done') return false
  return !focused.viewing.includes(item.sessionId)
}

/** "Demo · Build box", with " · Global" for a Global panel session; the server alone without a project name. */
export const placeOf = (item: AttentionItem): string => attentionPlace(item)

/** How the server words a watched PR it could not read (server/src/prWatch/watcher.ts) */
const UNREADABLE = 'Can’t be read:'

/** As the legacy window words them, with the session's title for the agent's name. */
export function notificationText(kind: AttentionKind, item: AttentionItem): { title: string; body: string } {
  // A pull request notice (5c-1): "PR #12 changed", then where, then what changed; one the server
  // could not read (its text "Can’t be read: <reason>"): "PR #12 can’t be read", then where, then why.
  if (kind === 'pullRequest') {
    const text = item.pullRequest ?? ''
    const unreadable = text.startsWith(UNREADABLE)
    return {
      title: `${item.title} ${unreadable ? 'can’t be read' : 'changed'}`,
      body: `${placeOf(item)}\n${unreadable ? text.slice(UNREADABLE.length).trim() : text}`
    }
  }
  const title =
    kind === 'decision'
      ? `${item.title} needs a decision`
      : kind === 'done'
        ? `${item.title} finished`
        : `${item.title} needs your attention`
  const place = placeOf(item)
  return { title, body: kind === 'decision' && item.question ? `${place}\n${item.question}` : place }
}

/**
 * One alert sound for a batch of new entries, if any of their projects has
 * audioAlerts on. Played whether or not the notification is shown, as the
 * legacy window plays it for a session in view.
 */
export function wantsAlert(events: readonly { audioAlerts: boolean }[]): boolean {
  return events.some((e) => e.audioAlerts)
}

/**
 * Dismissing an entry: a pull request notice is cleared (5c-1); else its decision if it has one
 * (the menu labels it by that), else it is marked seen. A workflow decision (W2b) is answered on its
 * run, never dismissed: null.
 */
export function dismissRequest(item: AttentionItem):
  | { method: 'session.dismissDecision' | 'session.seen'; params: { projectId: string; sessionId: string } }
  | { method: 'prWatch.dismiss'; params: { projectId: string; worktreeId: string } }
  | null {
  if (item.workflowDecision) return null
  if (item.pullRequest !== undefined && item.worktreeId !== null) {
    return { method: 'prWatch.dismiss', params: { projectId: item.projectId, worktreeId: item.worktreeId } }
  }
  const params = { projectId: item.projectId, sessionId: item.sessionId }
  return item.question !== undefined ? { method: 'session.dismissDecision', params } : { method: 'session.seen', params }
}

/** What a click on the entry shows: its session, or for a workflow decision (W2b) its run */
export function selectFor(item: AttentionItem): SessionSelect {
  const select: SessionSelect = { projectId: item.projectId, sessionId: item.sessionId, worktreeId: item.worktreeId }
  return item.workflowDecision ? { ...select, workflowRun: { workflowId: item.workflowDecision.workflowId, runId: item.workflowDecision.runId } } : select
}
