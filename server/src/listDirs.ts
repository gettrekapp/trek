// `server.listDirs` (capability `listDirs`): the folders inside a path on the server's machine, for
// the Add repository dialog's folder browser. Only under the allowed roots, as `server.addRepo`.
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DirListing, DirEntry } from '../../src/shared/protocolV2.ts'
import { codedError } from './errors.ts'
import type { PathGuard } from './paths.ts'

/** The most folders one listing returns; past it the listing says `truncated`. */
export const MAX_DIR_ENTRIES = 1000

/** A repository's main checkout: its `.git` is a folder. A linked worktree's is a file, and is not offered. */
function isCheckout(dir: string): boolean {
  try {
    return statSync(join(dir, '.git')).isDirectory()
  } catch {
    return false
  }
}

/** A folder, or a link to one (followed); a broken link is neither. */
function isDir(dir: string, entry: Dirent): boolean {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return statSync(join(dir, entry.name)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Lists `path`'s folders (hidden ones left out), A to Z, each marked `repo` when it is a
 * repository's main checkout (its `.git` a folder; a linked worktree is not). With no path it opens the first root. The roots: the guard's own,
 * or on the local server (a permissive guard) the home folder. PATH_DENIED outside them;
 * NOT_FOUND when the folder can't be read.
 */
export function listDirs(guard: PathGuard, path: string | undefined, home: string = homedir()): DirListing {
  const roots = guard.isPermissive ? [home] : guard.browseRoots()
  const target = path ?? roots[0]
  if (target === undefined) throw codedError('NOT_FOUND', 'This server has no allowed roots yet: register a repository on it with `trek-server add`')
  const resolved = guard.check(target)
  let dirents: Dirent[]
  try {
    dirents = readdirSync(resolved, { withFileTypes: true })
  } catch (err) {
    throw codedError('NOT_FOUND', `Can't read ${target}: ${(err as Error).message}`)
  }
  const folders = dirents
    .filter((entry) => !entry.name.startsWith('.') && isDir(resolved, entry))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  const entries: DirEntry[] = folders.slice(0, MAX_DIR_ENTRIES).map((name) => {
    const full = join(resolved, name)
    return { name, path: full, repo: isCheckout(full) }
  })
  return { path: resolved, parent: parentOf(guard, resolved), roots, entries, truncated: folders.length > MAX_DIR_ENTRIES }
}

/** The folder above, while it is still allowed; null at the top. */
function parentOf(guard: PathGuard, path: string): string | null {
  const up = dirname(path)
  if (up === path) return null
  try {
    return guard.check(up)
  } catch {
    return null
  }
}
