// The preview plugin's records (hosted previews P2): which cloud environment a branch has, in the
// plugin's data folder (records.json, 0600). Keyed by project, repository and branch, so a worktree
// moved or promoted keeps its environment. Read fresh on each call (small file, rare calls).
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/shared/plugins/server.ts'

export interface RecordKey {
  projectId: string
  repoId: string
  branch: string
}

export interface PreviewRecord {
  environmentId: string
  url: string
  size: string
  lastDeployId?: string
  lastDeployAt?: number
  lastSnapshotBytes?: number
}

interface FileShape {
  version: 1
  records: Record<string, PreviewRecord>
}

const keyOf = (k: RecordKey): string => JSON.stringify([k.projectId, k.repoId, k.branch])

export class RecordStore {
  private readonly file: string
  constructor(file: string) {
    this.file = file
  }

  #read(): FileShape {
    if (!existsSync(this.file)) return { version: 1, records: {} }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as FileShape
      if (parsed && typeof parsed === 'object' && parsed.records && typeof parsed.records === 'object') return { version: 1, records: parsed.records }
    } catch {
      // unreadable: treated as empty until the next write replaces it
    }
    return { version: 1, records: {} }
  }

  #write(data: FileShape): void {
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n', 0o600)
  }

  /** Every record of the project, with its repository and branch */
  listFor(projectId: string): (RecordKey & PreviewRecord)[] {
    const out: (RecordKey & PreviewRecord)[] = []
    for (const [k, r] of Object.entries(this.#read().records)) {
      let parts: unknown
      try {
        parts = JSON.parse(k)
      } catch {
        continue
      }
      if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== projectId) continue
      out.push({ projectId, repoId: String(parts[1]), branch: String(parts[2]), ...r })
    }
    return out
  }

  get(k: RecordKey): PreviewRecord | null {
    const r = this.#read().records[keyOf(k)]
    return r ? { ...r } : null
  }

  set(k: RecordKey, record: PreviewRecord): void {
    const data = this.#read()
    data.records[keyOf(k)] = record
    this.#write(data)
  }

  /** Patches the record; with `environmentId`, only while the record still names that environment */
  update(k: RecordKey, patch: Partial<PreviewRecord>, environmentId?: string): void {
    const data = this.#read()
    const cur = data.records[keyOf(k)]
    if (!cur || (environmentId !== undefined && cur.environmentId !== environmentId)) return
    data.records[keyOf(k)] = { ...cur, ...patch }
    this.#write(data)
  }

  /** Drops the record; with `environmentId`, only while the record still names that environment */
  forget(k: RecordKey, environmentId?: string): void {
    const data = this.#read()
    const cur = data.records[keyOf(k)]
    if (!cur || (environmentId !== undefined && cur.environmentId !== environmentId)) return
    delete data.records[keyOf(k)]
    this.#write(data)
  }
}
