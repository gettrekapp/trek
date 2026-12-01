// The worktrees' own simulators (iOS Simulator S3): <dataDir>/plugins/sim/devices.json, keyed by project, repository
// and branch (a worktree's id changes on promote; its branch doesn't), plus the server-wide boot limit.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/shared/plugins/server.ts'

export interface OwnRecord {
  udid: string
  projectId: string
  repoId: string
  branch: string
  name: string
  createdAt: number
  lastUsed: number
  /** The worktree it was made for (left out in records from before it was kept): the sweep keeps it while that row is there */
  worktreeId?: string
  /** When a start-up sweep first found its project missing; cleared once the project is found */
  goneSince?: number
}
export const DEFAULT_BOOT_LIMIT = 3
const MAX_NAME = 100
/** By code points, so a character outside the BMP is never cut in half */
export const ownName = (repo: string, branch: string): string => Array.from(`Trek – ${repo} – ${branch}`).slice(0, MAX_NAME).join('')
/** A touch within this of the saved lastUsed changes memory only */
const TOUCH_SAVE_MS = 60_000
const isRecord = (r: unknown): r is OwnRecord => {
  const o = r as Record<string, unknown> | null
  return !!o && ['udid', 'projectId', 'repoId', 'branch', 'name'].every((k) => typeof o[k] === 'string' && o[k] !== '') &&
    Number.isFinite(o.createdAt) && Number.isFinite(o.lastUsed) &&
    (o.worktreeId === undefined || (typeof o.worktreeId === 'string' && o.worktreeId !== '')) &&
    (o.goneSince === undefined || Number.isFinite(o.goneSince))
}
const validLimit = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 10

export function createOwned(options: { file: string; now?: () => number; log: (message: string) => void }) {
  const now = options.now ?? Date.now
  let own: OwnRecord[] = []
  let limit = DEFAULT_BOOT_LIMIT
  try {
    const text = readFileSync(options.file, 'utf8')
    const data = JSON.parse(text) as { own?: unknown; bootLimit?: unknown }
    own = Array.isArray(data.own) ? data.own.filter(isRecord) : []
    if (validLimit(data.bootLimit)) limit = data.bootLimit
    if (!Array.isArray(data.own) || own.length !== data.own.length) {
      // Records were dropped: the original is kept before the next save overwrites it.
      options.log(`[sim] devices.json had records Trek couldn't read; the original is kept as devices.json.bad`)
      try { writeFileSync(`${options.file}.bad`, text, { mode: 0o600 }) } catch (e) { options.log(`[sim] could not write devices.json.bad: ${(e as Error).message}`) }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.log(`[sim] devices.json is unreadable (${(err as Error).message}); set aside as devices.json.bad, starting empty`)
      try { renameSync(options.file, `${options.file}.bad`) } catch {}
    }
  }
  /** The lastUsed last written, per udid */
  const savedUse = new Map(own.map((r) => [r.udid, r.lastUsed]))
  // Memory is authoritative: a failed save is logged, and the next one writes everything.
  const save = (): void => {
    try {
      writeFileAtomic(options.file, JSON.stringify({ version: 1, bootLimit: limit, own }, null, 1), 0o600)
      for (const r of own) savedUse.set(r.udid, r.lastUsed)
    } catch (err) {
      options.log(`[sim] could not save devices.json: ${(err as Error).message}`)
    }
  }
  return {
    all: (): readonly OwnRecord[] => own,
    find: (projectId: string, repoId: string, branch: string): OwnRecord | undefined =>
      own.find((r) => r.projectId === projectId && r.repoId === repoId && r.branch === branch),
    byUdid: (udid: string): OwnRecord | undefined => own.find((r) => r.udid === udid),
    add(r: Omit<OwnRecord, 'createdAt' | 'lastUsed' | 'goneSince'>): OwnRecord {
      const t = now()
      const full = { ...r, createdAt: t, lastUsed: t }
      own = [...own.filter((x) => x.udid !== r.udid), full]
      save()
      return full
    },
    remove(udid: string): void {
      if (!own.some((r) => r.udid === udid)) return
      own = own.filter((r) => r.udid !== udid)
      savedUse.delete(udid)
      save()
    },
    touch(udid: string): void {
      const r = own.find((x) => x.udid === udid)
      if (!r) return
      r.lastUsed = now()
      if (r.lastUsed - (savedUse.get(udid) ?? 0) >= TOUCH_SAVE_MS) save()
    },
    /** The record's project was not found (the first time only is kept) */
    markGone(udid: string, at: number = now()): void {
      const r = own.find((x) => x.udid === udid)
      if (!r || r.goneSince !== undefined) return
      r.goneSince = at
      save()
    },
    clearGone(udid: string): void {
      const r = own.find((x) => x.udid === udid)
      if (!r || r.goneSince === undefined) return
      delete r.goneSince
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
