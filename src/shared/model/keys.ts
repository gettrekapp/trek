// Keys used inside the v2 model. No runtime imports.

/**
 * Entry of ProjectSettings.worktreeOrder in the legacy form: a worktree's repository id and path. Repository ids never
 * contain a space.
 */
export function worktreeOrderKey(repoId: string, path: string): string {
  return `${repoId} ${path}`
}

/**
 * Entry of ProjectSettings.worktreeOrder in the id form (`<repoId> id:<worktreeId>`), which clients write since rows
 * may share a path. A path never starts with `id:` (absolute paths start with `/`, `\` or a drive letter).
 */
export function worktreeIdOrderKey(repoId: string, worktreeId: string): string {
  return `${repoId} id:${worktreeId}`
}

/** An entry in either form; null for one with no repository part */
export function parseOrderKey(key: string): { repoId: string; worktreeId: string } | { repoId: string; path: string } | null {
  const space = key.indexOf(' ')
  if (space <= 0) return null
  const repoId = key.slice(0, space)
  const rest = key.slice(space + 1)
  return rest.startsWith('id:') ? { repoId, worktreeId: rest.slice(3) } : { repoId, path: rest }
}

/** `order` without the worktree's entries, in both forms */
export function withoutWorktreeOrder(order: readonly string[], repoId: string, worktree: { id: string; path: string }): string[] {
  const gone = new Set([worktreeIdOrderKey(repoId, worktree.id), worktreeOrderKey(repoId, worktree.path)])
  return order.filter((k) => !gone.has(k))
}
