// The worktrees' own simulators (iOS Simulator S3): <dataDir>/plugins/sim/devices.json, keyed by project, repository
// and branch (a worktree's id changes on promote; its branch doesn't), plus the server-wide boot limit.
import { readFileSync, renameSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/shared/plugins/server.ts'

export interface OwnRecord { udid: string; projectId: string; repoId: string; branch: string; name: string; createdAt: number; lastUsed: number }
export const DEFAULT_BOOT_LIMIT = 3
const MAX_NAME = 100
export const ownName = (repo: string, branch: string): string => `Trek – ${repo} – ${branch}`.slice(0, MAX_NAME)
const isRecord = (r: unknown): r is OwnRecord => {
  const o = r as Record<string, unknown> | null
  return !!o && ['udid', 'projectId', 'repoId', 'branch', 'name'].every((k) => typeof o[k] === 'string' && o[k] !== '') &&
    Number.isFinite(o.createdAt) && Number.isFinite(o.lastUsed)
}
const validLimit = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 10

export function createOwned(options: { file: string; now?: () => number; log: (message: string) => void }) {
  const now = options.now ?? Date.now
  let own: OwnRecord[] = []
  let limit = DEFAULT_BOOT_LIMIT
  try {
    const data = JSON.parse(readFileSync(options.file, 'utf8')) as { own?: unknown; bootLimit?: unknown }
    own = Array.isArray(data.own) ? data.own.filter(isRecord) : []
    if (validLimit(data.bootLimit)) limit = data.bootLimit
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.log(`[sim] devices.json is unreadable (${(err as Error).message}); set aside as devices.json.bad, starting empty`)
      try { renameSync(options.file, `${options.file}.bad`) } catch {}
    }
  }
  const save = (): void => writeFileAtomic(options.file, JSON.stringify({ version: 1, bootLimit: limit, own }, null, 1), 0o600)
  return {
    all: (): readonly OwnRecord[] => own,
    find: (projectId: string, repoId: string, branch: string): OwnRecord | undefined =>
      own.find((r) => r.projectId === projectId && r.repoId === repoId && r.branch === branch),
    byUdid: (udid: string): OwnRecord | undefined => own.find((r) => r.udid === udid),
    add(r: Omit<OwnRecord, 'createdAt' | 'lastUsed'>): OwnRecord {
      const t = now()
      const full = { ...r, createdAt: t, lastUsed: t }
      own = [...own.filter((x) => x.udid !== r.udid), full]
      save()
      return full
    },
    remove(udid: string): void {
      if (!own.some((r) => r.udid === udid)) return
      own = own.filter((r) => r.udid !== udid)
      save()
    },
    touch(udid: string): void {
      const r = own.find((x) => x.udid === udid)
      if (!r) return
      r.lastUsed = now()
      save()
    },
    bootLimit: (): number => limit,
    setBootLimit(n: unknown): number {
      if (!validLimit(n)) throw new Error('The boot limit must be a whole number from 1 to 10')
      limit = n
      save()
      return limit
    }
  }
}
export type Owned = ReturnType<typeof createOwned>
