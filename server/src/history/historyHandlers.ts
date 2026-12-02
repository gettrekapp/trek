// `history.list` (PROTOCOL.md, "Worktree history" and "Project history"): with `repoId` and `branch` a
// branch's own history; otherwise (or with `scope: 'feed'`) the project feed, filtered. Newest first, a page at a time.
import { HISTORY_PAGE_SIZE } from '../../../src/shared/model/history.ts'
import { HISTORY_FEED_TYPES } from '../../../src/shared/historyLevel.ts'
import { codedError } from '../errors.ts'
import { repoIn } from '../projects/model.ts'
import { requireBranch } from '../validate.ts'
import type { V2Context } from '../v2.ts'

type Handler = (params: any, ctx: V2Context) => unknown

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const ACTORS = ['user', 'mcp', 'trek']

export const historyHandlers: Record<string, Handler> = {
  'history.list': (p, ctx) => {
    const project = ctx.projects.require(p.projectId)
    if (p.before !== undefined && typeof p.before !== 'string') throw bad('before must be an event id')
    let limit = HISTORY_PAGE_SIZE
    if (p.limit !== undefined) {
      if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > HISTORY_PAGE_SIZE) throw bad(`limit must be an integer from 1 to ${HISTORY_PAGE_SIZE}`)
      limit = p.limit
    }
    if (p.scope !== undefined && p.scope !== 'feed') throw bad("scope must be 'feed'")
    const feed = p.scope === 'feed'
    if (!feed && p.branch !== undefined && p.repoId !== undefined) {
      const repo = repoIn(project, p.repoId)
      const branch = requireBranch(p.branch)
      if (!ctx.history) return { events: [], more: false }
      return ctx.history.list(project.id, repo.id, branch, { before: p.before, limit })
    }
    if (p.branch !== undefined && p.repoId === undefined) throw bad('branch needs repoId')
    if (p.level !== undefined && ![1, 2, 3].includes(p.level)) throw bad('level must be 1, 2 or 3')
    if (p.types !== undefined && (!Array.isArray(p.types) || p.types.some((t: unknown) => !(HISTORY_FEED_TYPES as readonly unknown[]).includes(t)))) {
      throw bad(`types must be a list of ${HISTORY_FEED_TYPES.join(', ')}`)
    }
    if (p.types?.length === 0) throw bad(`types must name at least one of ${HISTORY_FEED_TYPES.join(', ')}`)
    if (p.actor !== undefined && !ACTORS.includes(p.actor)) throw bad('actor must be user, mcp or trek')
    const repoId = p.repoId === undefined ? undefined : repoIn(project, p.repoId).id
    const branch = p.branch === undefined ? undefined : requireBranch(p.branch)
    if (!ctx.history) return { events: [], more: false }
    return ctx.history.feed(project.id, { level: p.level, types: p.types, repoId, branch, actor: p.actor, before: p.before, limit })
  }
}
