import type { BotSnapshot, BotWorktreeSnapshot } from '../../shared/bot'

/** Terminal status is a guess from output, so only a move into one of these wakes the bot. */
const WAKING_STATUSES = new Set(['done', 'attention', 'exited'])

/** Change lines go into the bot's prompt, so a title or path must stay on its own line. */
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()

export function describeChanges(prev: BotSnapshot | null, next: BotSnapshot): string[] {
  if (!prev) return ['First look at this project: nothing has been recorded yet.']
  const changes: string[] = []

  // By id when both entries have one: a worker's clone can sit at home's path. An entry without an id (a snapshot
  // saved before ids) matches by path, one entry each, the same branch first (SP9).
  const unmatched = new Set(prev.worktrees)
  const pairs: [BotWorktreeSnapshot, BotWorktreeSnapshot | undefined][] = next.worktrees.map((w) => {
    const old = w.id === undefined ? undefined : prev.worktrees.find((p) => p.id === w.id && unmatched.has(p))
    if (old) unmatched.delete(old)
    return [w, old]
  })
  for (const pair of pairs) {
    const [w] = pair
    if (pair[1]) continue
    const candidates = [...unmatched].filter((p) => p.path === w.path && (p.id === undefined || w.id === undefined))
    const old = candidates.find((p) => p.branch === w.branch) ?? candidates[0]
    if (old) {
      unmatched.delete(old)
      pair[1] = old
    }
  }
  for (const [tree, old] of pairs) {
    if (!old) changes.push(`new worktree ${oneLine(tree.path)} on ${tree.branch ?? 'no branch'}`)
    else if (old.head !== tree.head || old.branch !== tree.branch) {
      changes.push(`worktree ${oneLine(tree.path)} moved to ${tree.branch ?? 'no branch'} at ${tree.head ?? 'unknown'}`)
    }
  }
  for (const tree of unmatched) changes.push(`worktree removed: ${oneLine(tree.path)}`)

  const prevSessions = new Map(prev.sessions.map((s) => [s.id, s]))
  const nextSessions = new Map(next.sessions.map((s) => [s.id, s]))
  for (const [id, session] of nextSessions) {
    const old = prevSessions.get(id)
    if (!old) {
      changes.push(`session "${oneLine(session.title)}" (${id}) started: ${session.status}`)
    } else if (old.status !== session.status && WAKING_STATUSES.has(session.status)) {
      changes.push(`session "${oneLine(session.title)}" (${id}) went from ${old.status} to ${session.status}`)
    }
    const wasWaiting = old?.decision ?? false
    if (!wasWaiting && session.decision) {
      changes.push(`session "${oneLine(session.title)}" (${id}) is waiting on a user decision`)
    } else if (wasWaiting && !session.decision) {
      changes.push(`session "${oneLine(session.title)}" (${id}) decision was answered`)
    }
  }
  for (const [id, session] of prevSessions) {
    if (!nextSessions.has(id)) changes.push(`session "${oneLine(session.title)}" (${id}) ended`)
  }

  if (prev.heartbeat !== next.heartbeat) changes.push('HEARTBEAT.md changed')
  return changes
}
