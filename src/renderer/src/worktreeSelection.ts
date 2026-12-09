// Which worktree row the window shows, and which instance (tab group) it is. Pure: store.ts calls and re-exports these,
// and `node --test` imports them (store.ts itself does not import under Node).
import { pathBaseName } from '../../shared/pathName.ts'
import { primaryWorktreeId } from '../../shared/repositories.ts'
import { isMainOn } from '../../shared/workerRows.ts'
import {
  hostKey,
  type GitWorktreeInfo,
  type ProjectFile,
  type Repository,
  type WorktreeInstance
} from '../../shared/types.ts'

/**
 * The window's selection: a row by its v2 worktree id (an instance id until git lists its row). `repoId` is stamped on
 * selection, so a row that later vanishes still has a repository. `path` is only a hint, to find the row again when its
 * id is gone (a re-imported project); two servers' rows can share one.
 */
/**
 * The selected row, by its id. `path` is only a hint for finding the row again when its id is gone (a re-imported
 * project), and `serverId` (the row's worker server; absent: home) keeps that hint on the row's own server.
 */
export type SelectedWorktree = { worktreeId: string; repoId?: string; path?: string; serverId?: string }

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

const rowsOf = (project: ProjectFile, hostWorktrees: Record<string, GitWorktreeInfo[]>): GitWorktreeInfo[] =>
  project.repositories.flatMap((r) => hostWorktrees[`${r.id} ${hostKey()}`] ?? [])

/** The legacy instance id (tab group) of a row: home's main checkout is its repository's primary tab, any other row its own id */
export function instanceIdOfRow(row: Pick<GitWorktreeInfo, 'worktreeId' | 'repoId' | 'isMain' | 'worker'>): string {
  return isMainOn(row) && row.repoId !== undefined ? primaryWorktreeId(row.repoId) : row.worktreeId
}

/** A live row's instance: home's main row is the primary tab, any other row (a worker's main row too) the instance with its id */
export function instanceForInfo(
  project: ProjectFile,
  info: GitWorktreeInfo
): WorktreeInstance | undefined {
  const repo = repoById(project, info.repoId)
  if (!repo) return undefined
  return isMainOn(info) ? primaryWorktree(repo) : repo.worktrees.find((w) => w.id === info.worktreeId)
}

/** The row a v2 id or an instance id names (a primary id: home's main row of that repository) */
export function rowFor(
  project: ProjectFile,
  hostWorktrees: Record<string, GitWorktreeInfo[]>,
  id: string
): GitWorktreeInfo | undefined {
  const rows = rowsOf(project, hostWorktrees)
  const byId = rows.find((w) => w.worktreeId === id)
  if (byId) return byId
  const repo = project.repositories.find((r) => primaryWorktreeId(r.id) === id)
  return repo ? rows.find((w) => w.repoId === repo.id && isMainOn(w)) : undefined
}

export function selectionOfRow(row: GitWorktreeInfo): SelectedWorktree {
  return {
    worktreeId: row.worktreeId,
    path: row.path,
    ...(row.repoId !== undefined ? { repoId: row.repoId } : {}),
    ...(row.worker ? { serverId: row.worker.id } : {})
  }
}

/**
 * What selecting `id` (a v2 id or an instance id) sets. By id, never by path: two servers' rows can share one. An
 * instance git has not listed yet is selected by its own id.
 */
export function selectTarget(
  project: ProjectFile,
  hostWorktrees: Record<string, GitWorktreeInfo[]>,
  id: string
): { selected: SelectedWorktree | null; activeWorktreeId: string | null } {
  const row = rowFor(project, hostWorktrees, id)
  if (row) return { selected: selectionOfRow(row), activeWorktreeId: instanceIdOfRow(row) }
  const repo = repoOfWorktreeId(project, id)
  const instance = repo ? repoWorktrees(repo).find((w) => w.id === id) : undefined
  if (!repo || !instance) return { selected: null, activeWorktreeId: null }
  return { selected: { worktreeId: id, path: instance.path, repoId: repo.id }, activeWorktreeId: id }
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
  return repoById(project, selected.repoId) ?? repoOfWorktreeId(project, selected.worktreeId)
}

/**
 * The row to show for the selection, by id. Anything without a row of its own (an instance id, a gone row) falls back
 * to its repository's main row, home's. Never to another repository's: a tag or note set there would land in the
 * wrong place.
 */
export function selectedWorktreeInfo(
  project: ProjectFile,
  worktrees: GitWorktreeInfo[],
  selected: SelectedWorktree | null,
  activeWorktreeId: string | null
): GitWorktreeInfo | undefined {
  const exact = selected ? worktrees.find((w) => w.worktreeId === selected.worktreeId) : undefined
  if (exact) return exact
  const repo = selectedRepository(project, selected, activeWorktreeId)
  return repo && worktrees.find((w) => w.repoId === repo.id && isMainOn(w))
}
