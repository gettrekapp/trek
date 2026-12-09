// Which worktree row the window shows, and which instance (tab group) it is. Pure: store.ts calls and re-exports these,
// and `node --test` imports them (store.ts itself does not import under Node).
import { pathBaseName } from '../../shared/pathName.ts'
import { primaryWorktreeId } from '../../shared/repositories.ts'
import { isMainOn } from '../../shared/workerRows.ts'
import {
  sameWorktree,
  type GitWorktreeInfo,
  type ProjectFile,
  type Repository,
  type WorktreeInstance,
  type WorktreeLocator
} from '../../shared/types.ts'

/** repoId is stamped on selection, so a row that later vanishes still has a repository. */
export type SelectedWorktree = WorktreeLocator & { repoId?: string }

export function primaryWorktree(repo: Repository): WorktreeInstance {
  return { id: primaryWorktreeId(repo.id), name: pathBaseName(repo.path), path: repo.path }
}

/** Primary tab first, then the added worktree instances. */
export function repoWorktrees(repo: Repository): WorktreeInstance[] {
  return [primaryWorktree(repo), ...repo.worktrees]
}

/** Every repository's worktrees, in section order. */
export function allWorktrees(project: ProjectFile): WorktreeInstance[] {
  return project.repositories.flatMap(repoWorktrees)
}

export function repoById(project: ProjectFile, repoId: string | undefined): Repository | undefined {
  return project.repositories.find((r) => r.id === repoId)
}

/** The repository owning a worktree instance id (primary ids included). */
export function repoOfWorktreeId(project: ProjectFile, worktreeId: string): Repository | undefined {
  return project.repositories.find((r) => repoWorktrees(r).some((w) => w.id === worktreeId))
}

/** The repository of a worktree that may have no instance yet. */
export function repoOfLocator(
  project: ProjectFile,
  hostWorktrees: Record<string, GitWorktreeInfo[]>,
  loc: WorktreeLocator
): Repository | undefined {
  const instanceOwner = project.repositories.find((r) =>
    repoWorktrees(r).some((w) => sameWorktree(w, loc))
  )
  if (instanceOwner) return instanceOwner
  const info = Object.values(hostWorktrees)
    .flat()
    .find((w) => sameWorktree(w, loc))
  return repoById(project, info?.repoId)
}

/** A live row's instance. Home's main checkout matches by isMain, not path: git
 * reports the resolved path, which can differ from the stored Repository.path.
 * A worker's main checkout (2c-2b) is matched by path, as its other rows are. */
export function instanceForInfo(
  project: ProjectFile,
  info: GitWorktreeInfo
): WorktreeInstance | undefined {
  const repo = repoById(project, info.repoId)
  if (!repo) return undefined
  return isMainOn(info)
    ? primaryWorktree(repo)
    : repo.worktrees.find((w) => sameWorktree(w, info))
}

/** The repository the selection belongs to, whether or not it has rows. */
function selectedRepository(
  project: ProjectFile,
  selected: SelectedWorktree | null,
  activeWorktreeId: string | null
): Repository | undefined {
  const active = activeWorktreeId ? repoOfWorktreeId(project, activeWorktreeId) : undefined
  if (active) return active
  if (!selected) return project.repositories[0]
  return (
    repoById(project, selected.repoId) ??
    project.repositories.find((r) => repoWorktrees(r).some((w) => sameWorktree(w, selected)))
  )
}

/**
 * The row to show for the selection. A selected primary holds the stored path,
 * which can differ from git's resolved one, so anything without a row of its own
 * falls back to its repository's main row. Never to another repository's: a tag
 * or note set there would land in the wrong place.
 */
export function selectedWorktreeInfo(
  project: ProjectFile,
  worktrees: GitWorktreeInfo[],
  selected: SelectedWorktree | null,
  activeWorktreeId: string | null
): GitWorktreeInfo | undefined {
  const exact = selected ? worktrees.find((w) => sameWorktree(w, selected)) : undefined
  if (exact) return exact
  const repo = selectedRepository(project, selected, activeWorktreeId)
  return repo && worktrees.find((w) => w.repoId === repo.id && isMainOn(w))
}
