// Worktrees as MCP tools see them (the desktop's describeWorktree, minus client UI state).
import { isAbsolute } from 'node:path'
import type { Project, Repository, Worktree } from '../../../src/shared/model/types'
import { codedError } from '../errors.ts'
import { realOrResolved as real } from '../repos.ts'

export function describeWorktree(project: Project, repo: Repository, w: Worktree) {
  const data = w.branch && Object.hasOwn(repo.branchData, w.branch) ? repo.branchData[w.branch] : {}
  const tagName = (id?: string) => project.settings.worktreeTags?.find((t) => t.id === id)?.name
  const customName = (id: string) => project.settings.customTags?.find((t) => t.id === id)?.name ?? id
  return {
    worktree: w.id,
    repo: repo.name,
    repoId: repo.id,
    path: w.path,
    branch: w.branch,
    primary: w.isMain,
    missing: w.missing ?? false,
    tag: tagName(data.tag),
    customTags: (data.customTags ?? []).map(customName),
    ticket: data.ticket,
    pullRequest: data.pr,
    watchingPullRequest: data.prWatch !== undefined,
    note: data.note,
    dirty: w.dirty,
    ahead: w.ahead,
    behind: w.behind,
    loaded: w.loaded,
    sessions: w.sessions.map((s) => ({
      terminalId: s.id,
      title: s.title,
      status: s.status,
      llm: s.llm,
      queue: s.queue,
      decision: s.decision?.question ?? null
    }))
  }
}

/**
 * A worktree by id, then path, then branch or name. A path several rows share (a worker's clone at home's path) names
 * the row on `preferServer` (the worker a bridged call came from) when it has one there, else home's own row (no
 * `server`), else the first. A branch/name in several repositories is ambiguous, unless exactly one of the matches is
 * home's own: then that one (2c-2b).
 */
export function resolveWorktree(project: Project, ref: unknown, preferServer?: string): { repo: Repository; worktree: Worktree } {
  if (typeof ref !== 'string' || ref.trim() === '') throw codedError('BAD_REQUEST', 'worktree is required')
  const all = project.repositories.flatMap((repo) => repo.worktrees.map((worktree) => ({ repo, worktree })))
  const byId = all.find((x) => x.worktree.id === ref)
  if (byId) return byId
  if (isAbsolute(ref)) {
    const byPath = all.filter((x) => x.worktree.path === ref || real(x.worktree.path) === real(ref))
    const hit = (preferServer !== undefined ? byPath.find((x) => x.worktree.server?.id === preferServer) : undefined) ?? byPath.find((x) => !x.worktree.server) ?? byPath[0]
    if (hit) return hit
  }
  const named = all.filter((x) => x.worktree.branch === ref || x.worktree.name === ref)
  if (named.length === 1) return named[0]
  // 2c-2b: a worker's main checkout is also on the default branch: home's own row wins when it is the only one
  const home = named.filter((x) => !x.worktree.server)
  if (home.length === 1) return home[0]
  if (named.length > 1) {
    throw codedError('BAD_REQUEST', `"${ref}" matches several worktrees; pass a path: ${named.map((x) => `${x.repo.name}: ${x.worktree.path}`).join(', ')}`)
  }
  throw codedError('NOT_FOUND', `No worktree "${ref}" in this project`)
}
