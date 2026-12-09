// terminals.json: every project's shell terminals, without their ptys (a pty never outlives the server).
import { readFileSync, existsSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/shared/plugins/server.ts'
import type { ShellTerminal } from '../shared/terminals.ts'

export interface ShellStore {
  /** The project's terminals, in creation order */
  list(projectId: string): ShellTerminal[]
  /** Every project's, in creation order */
  all(): ShellTerminal[]
  get(id: string): ShellTerminal | undefined
  /** Adds or replaces it, then saves; a failed save throws and changes nothing */
  put(terminal: ShellTerminal): void
  /** Drops it, then saves; a failed save throws and changes nothing */
  remove(id: string): void
}

interface FileShape {
  version: 1
  terminals: ShellTerminal[]
}

/** Without its pty: a saved running terminal comes back stopped */
function forDisk(t: ShellTerminal): ShellTerminal {
  const { ptyId: _ptyId, ...rest } = t
  return rest.status === 'running' ? { ...rest, status: 'stopped' } : rest
}

export function openShellStore(file: string, warn: (message: string) => void): ShellStore {
  const terminals = new Map<string, ShellTerminal>()
  if (existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape> | null
      const saved: unknown[] = Array.isArray(data?.terminals) ? data.terminals : []
      for (const t of saved) {
        // A hand-edited entry without its ids is skipped, not fatal
        if (typeof t !== 'object' || t === null) continue
        const { id, projectId } = t as Partial<ShellTerminal>
        if (typeof id === 'string' && typeof projectId === 'string') terminals.set(id, forDisk(t as ShellTerminal))
      }
    } catch (err) {
      warn(`[shell] ${file} could not be read; starting with no terminals: ${(err as Error).message}`)
    }
  }
  const save = (): void => {
    const data: FileShape = { version: 1, terminals: [...terminals.values()].map(forDisk) }
    writeFileAtomic(file, JSON.stringify(data, null, 2), 0o600)
  }
  /** `change`, then a save; when the save throws, the terminals as they were (order included) */
  const saved = (change: () => void): void => {
    const before = [...terminals]
    change()
    try {
      save()
    } catch (err) {
      terminals.clear()
      for (const [id, t] of before) terminals.set(id, t)
      throw err
    }
  }
  return {
    list: (projectId) => [...terminals.values()].filter((t) => t.projectId === projectId),
    all: () => [...terminals.values()],
    get: (id) => terminals.get(id),
    put: (t) => saved(() => terminals.set(t.id, t)),
    remove: (id) => {
      if (terminals.has(id)) saved(() => terminals.delete(id))
    }
  }
}
