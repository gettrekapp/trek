// How high-level a history entry is: 1 Milestones, 2 Changes, 3 Everything. Pure and never stored,
// so it can be retuned freely. A view at level N shows the entries of level ≤ N.
import type { HistoryEvent, SubjectType } from './model/history.ts'

export type HistoryLevel = 1 | 2 | 3
export const HISTORY_LEVELS: readonly { level: HistoryLevel; label: string }[] = [
  { level: 1, label: 'Milestones' },
  { level: 2, label: 'Changes' },
  { level: 3, label: 'Everything' }
]
export const DEFAULT_HISTORY_LEVEL: HistoryLevel = 2

export type HistoryFeedType = 'worktree' | SubjectType
export const HISTORY_FEED_TYPES: readonly HistoryFeedType[] = ['worktree', 'automation', 'workflow', 'task', 'session']

export const subjectType = (e: HistoryEvent): HistoryFeedType => e.subject?.type ?? 'worktree'

const MILESTONES = new Set(['created', 'removed', 'promoted', 'demoted', 'moved.out', 'moved.in', 'task.completed', 'task.started', 'automation.created', 'automation.deleted', 'workflow.created', 'workflow.deleted'])
const CHANGES = new Set([
  'status', 'label.added', 'label.removed', 'note', 'ticket', 'ticket.status', 'ticket.assignee', 'pr.comment',
  'task.created', 'task.edited', 'task.reopened', 'task.archived', 'task.unarchived', 'task.deleted',
  'automation.edited', 'automation.enabled', 'automation.disabled',
  'workflow.edited', 'workflow.enabled', 'workflow.disabled', 'workflow.held'
])

export function historyLevel(e: HistoryEvent): HistoryLevel {
  const kind = e.kind as string
  if (MILESTONES.has(kind)) return 1
  if (CHANGES.has(kind)) return 2
  switch (kind) {
    case 'pr':
      return e.to ? 1 : 2
    case 'prWatch.off':
      return e.to ? 1 : 3
    case 'automation.run':
      return e.to?.text === 'failed' ? 1 : e.to?.text === 'ran' ? 2 : 3
    case 'workflow.run':
      return e.to?.text === 'failed' ? 1 : 2
    default:
      return 3
  }
}
