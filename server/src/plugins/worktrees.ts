// A project's worktrees and repositories as a plugin sees them (plugins E1): host.worktree(s),
// host.repos and the worktree lifecycle's hooks. Read only: core keeps the model.
import type { Repository, Worktree } from '../../../src/shared/model/types'
import type { PluginRepo, PluginWorktree } from '../../../src/shared/plugins/server.ts'

export const pluginWorktree = (repo: Repository, worktree: Worktree): PluginWorktree => ({
  id: worktree.id,
  repoId: repo.id,
  repoPath: repo.path,
  path: worktree.path,
  branch: worktree.branch ?? null,
  present: worktree.missing !== true
})

/** The project's worktree `worktreeId` as a plugin sees it; undefined when it has none (host.worktree, sessionEnv) */
export function pluginWorktreeIn(project: { repositories: readonly Repository[] }, worktreeId: string): PluginWorktree | undefined {
  for (const repo of project.repositories) {
    const found = repo.worktrees.find((w) => w.id === worktreeId)
    if (found) return pluginWorktree(repo, found)
  }
  return undefined
}

export const pluginRepo = (repo: Repository): PluginRepo => ({ id: repo.id, path: repo.path, name: repo.name })
