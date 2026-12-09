// A worktree's row on the project screen, as on the desktop's sidebar: one mark for its sessions,
// its git marks, and a second line that is its branch's tag, ticket and pull request — or, when
// the row wants the user, the reason. Pure.
import { allLabels } from '../shared.ts'
import type { Project, Session, Worktree } from '../shared.ts'
import { noticeLine } from './prWatch.ts'

/** The row's one mark: the most pressing of its sessions' states. 'none' has no loaded session. */
export type RowMark = 'attention' | 'done' | 'working' | 'idle' | 'none'

export function rowMark(worktree: Pick<Worktree, 'loaded' | 'serverOffline'> & { sessions: readonly Pick<Session, 'status' | 'decision'>[] }): RowMark {
  if (!worktree.loaded || worktree.sessions.length === 0) return 'none'
  const decision = worktree.sessions.some((s) => !!s.decision)
  // On a worker server that is offline: its sessions keep their last status there, but nothing runs
  // here now; only a decision still waits on the user.
  if (worktree.serverOffline) return decision ? 'attention' : 'idle'
  const has = (status: Session['status']): boolean => worktree.sessions.some((s) => s.status === status)
  if (has('attention') || decision) return 'attention'
  if (has('done')) return 'done'
  if (has('working')) return 'working'
  return 'idle'
}

/** One session's mark, for a list of sessions. */
export function sessionMark(session: Pick<Session, 'status' | 'decision'>): RowMark {
  return rowMark({ loaded: true, sessions: [session] })
}

/** "↑2 ↓1" and whether there are uncommitted changes; null when clean, level, or not yet known. */
export function rowGit(worktree: Pick<Worktree, 'ahead' | 'behind' | 'dirty'>): { counts: string; dirty: boolean } | null {
  const bits: string[] = []
  if (worktree.ahead) bits.push(`↑${worktree.ahead}`)
  if (worktree.behind) bits.push(`↓${worktree.behind}`)
  const dirty = !!worktree.dirty
  return bits.length || dirty ? { counts: bits.join(' '), dirty } : null
}

/** How many sessions an unloaded worktree has saved (the row's "▸2"); 0 for a loaded one. */
export function rowSaved(worktree: Pick<Worktree, 'loaded'> & { sessions: readonly unknown[] }): number {
  return worktree.loaded ? 0 : worktree.sessions.length
}

export interface RowReason {
  kind: 'missing' | 'decision' | 'notice'
  text: string
}

/**
 * Why the row wants the user, in place of its tag, ticket and pull request. A missing worktree can
 * only be removed, so it comes first; a decision blocks an agent, so it outranks a notice.
 */
export function rowReason(worktree: Pick<Worktree, 'missing' | 'prNotice'> & { sessions: readonly Pick<Session, 'decision'>[] }): RowReason | null {
  if (worktree.missing) return { kind: 'missing', text: 'Missing on the server' }
  const questions = worktree.sessions.filter((s) => !!s.decision).map((s) => s.decision?.question)
  if (questions.length > 0) {
    const first = questions.find((q) => !!q)
    const more = questions.length - 1
    return { kind: 'decision', text: first ? `Decision: ${first}${more > 0 ? ` (+${more})` : ''}` : 'Needs a decision' }
  }
  if (worktree.prNotice) return { kind: 'notice', text: noticeLine(worktree.prNotice) }
  return null
}

/** The worker server a row lives on (⛰ name), whether it is offline, and its labels; null for the server's own rows. */
export function rowServer(
  worktree: Pick<Worktree, 'server' | 'serverOffline'>,
  project?: Pick<Project, 'workerStatus'> | null
): { name: string; offline: boolean; labels: string[] } | null {
  if (!worktree.server) return null
  return { name: worktree.server.name, offline: worktree.serverOffline === true, labels: allLabels(project?.workerStatus?.[worktree.server.id]?.labels) }
}

/** What a screen reader says for the row: its name, server, state, git marks and second line. */
export function rowLabel(input: { name: string; isMain: boolean; mark: RowMark; saved: number; git: { counts: string; dirty: boolean } | null; line: string; server?: { name: string; offline: boolean } | null }): string {
  const state: Record<RowMark, string> = { attention: 'needs you', done: 'finished', working: 'working', idle: 'idle', none: input.saved ? `${input.saved} saved session${input.saved === 1 ? '' : 's'}` : 'no sessions' }
  const parts = [input.isMain ? `${input.name}, main checkout` : input.name]
  if (input.server) parts.push(`on ${input.server.name}${input.server.offline ? ', offline' : ''}`)
  parts.push(state[input.mark])
  if (input.git?.dirty) parts.push('uncommitted changes')
  if (input.git?.counts) parts.push(input.git.counts.replace('↑', 'ahead ').replace('↓', 'behind '))
  if (input.line) parts.push(input.line)
  return parts.join(', ')
}
