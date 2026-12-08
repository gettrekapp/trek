// Claude Code's transcripts as usage records (AI usage page): every
// $CLAUDE_CONFIG_DIR/projects/**/*.jsonl (default ~/.claude/projects, subagents' files included)
// changed in the last week. Claude Code writes one line per content block, each with the reply's
// usage, and copies replies into a resumed session's file: a reply counts once, by message id and
// request id. Files are read incrementally: a grown file from the last complete line read.
import type { Stats } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WEEK_MS, type UsageRecord } from '../../../src/shared/plugins/usage.ts'

export function claudeProjectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim()
  return join(dir || join(homedir(), '.claude'), 'projects')
}

export interface ClaudeRecord extends UsageRecord {
  /** message id + request id; undefined when the line has neither (never deduplicated) */
  key: string | undefined
}

const count = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0)

/** One transcript line's reply usage; null for anything else */
export function claudeRecord(line: string): ClaudeRecord | null {
  if (!line.includes('"usage"')) return null
  let v: any
  try {
    v = JSON.parse(line)
  } catch {
    return null
  }
  if (v?.type !== 'assistant') return null
  const m = v.message
  const u = m?.usage
  if (!u || typeof u !== 'object' || typeof m.model !== 'string' || m.model === '<synthetic>') return null
  const at = Date.parse(v.timestamp)
  if (!Number.isFinite(at)) return null
  const id = typeof m.id === 'string' ? m.id : ''
  const req = typeof v.requestId === 'string' ? v.requestId : ''
  return {
    key: id || req ? `${id}:${req}` : undefined,
    at,
    model: m.model,
    input: count(u.input_tokens),
    output: count(u.output_tokens),
    cacheWrite: count(u.cache_creation_input_tokens),
    cacheRead: count(u.cache_read_input_tokens)
  }
}

interface FileState {
  size: number
  mtimeMs: number
  ino: number
  /** Bytes read: up to the last complete line */
  offset: number
  /** This file's replies of the last week, each reply once */
  records: ClaudeRecord[]
  keys: Set<string>
}

export interface ClaudeLogScan {
  records: ClaudeRecord[]
  /** Files and folders that could not be read this time */
  skippedFiles: number
}

const NEWLINE = 0x0a
/** How much of a file is read at a time */
export const READ_CHUNK_BYTES = 8 * 1024 * 1024
/** A line longer than this without a newline makes the file unreadable (skipped) */
export const MAX_LINE_BYTES = 64 * 1024 * 1024

class LineTooLong extends Error {}

const emptyState = (): FileState => ({ size: 0, mtimeMs: 0, ino: 0, offset: 0, records: [], keys: new Set() })

/** Parses the complete lines from `state.offset` to `size`, in chunks; moves the offset past the last complete line */
async function readNew(path: string, state: FileState, size: number, chunkBytes: number, maxLine: number): Promise<void> {
  const file = await open(path, 'r')
  try {
    // parsed aside and copied into the state only when the whole read succeeds
    const found: ClaudeRecord[] = []
    const keys = new Set(state.keys)
    let pos = state.offset
    let carry: Buffer = Buffer.alloc(0)
    let consumedTo = state.offset
    const chunk = Buffer.alloc(Math.max(1, Math.min(chunkBytes, size - pos)))
    while (pos < size) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - pos), pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : Buffer.from(chunk.subarray(0, bytesRead))
      const last = data.lastIndexOf(NEWLINE)
      if (last < 0) {
        carry = data
      } else {
        // whole lines only, so no multi-byte character is cut
        for (const l of data.subarray(0, last).toString('utf8').split('\n')) {
          const r = claudeRecord(l)
          if (!r) continue
          if (r.key !== undefined) {
            if (keys.has(r.key)) continue
            keys.add(r.key)
          }
          found.push(r)
        }
        consumedTo = pos - (data.length - last - 1)
        carry = data.subarray(last + 1)
      }
      if (carry.length > maxLine) throw new LineTooLong()
    }
    state.records = state.records.concat(found)
    state.keys = keys
    state.offset = consumedTo
  } finally {
    await file.close()
  }
}

export interface ClaudeLogScanner {
  /**
   * Every reply of the last week; callers at the same time share one scan. It takes no abort signal:
   * the scan is shared, so one caller's abort must not cancel it, and an aborted caller's scan still
   * fills the cache for the next.
   */
  scan(now: number): Promise<ClaudeLogScan>
  /** Files opened for reading so far (for tests) */
  fileReads(): number
  /** Records held in memory (for tests) */
  cachedRecords(): number
}

export interface ClaudeLogScannerOptions {
  chunkBytes?: number
  maxLineBytes?: number
}

export function createClaudeLogScanner(root: () => string = () => claudeProjectsRoot(), options: ClaudeLogScannerOptions = {}): ClaudeLogScanner {
  const chunkBytes = options.chunkBytes ?? READ_CHUNK_BYTES
  const maxLine = options.maxLineBytes ?? MAX_LINE_BYTES
  const files = new Map<string, FileState>()
  /** Files with a line over the limit: not read again until their size, mtime or inode changes */
  const stuck = new Map<string, { ino: number; size: number; mtimeMs: number }>()
  let reads = 0
  let running: Promise<ClaudeLogScan> | undefined

  /** Every .jsonl under dir; an unreadable subfolder counts as skipped and the rest carries on */
  async function walk(dir: string, out: string[], top: boolean): Promise<number> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (top) throw err
      // gone since the listing: normal session cleanup
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 0 : 1
    }
    let skipped = 0
    for (const e of entries) {
      const path = join(dir, e.name)
      if (e.isDirectory()) skipped += await walk(path, out, false)
      else if (e.name.endsWith('.jsonl')) out.push(path)
    }
    return skipped
  }

  function collect(now: number): Pick<ClaudeLogScan, 'records'> {
    const seen = new Set<string>()
    const records: ClaudeRecord[] = []
    for (const state of files.values()) {
      for (const r of state.records) {
        if (r.at < now - WEEK_MS) continue
        if (r.key !== undefined) {
          if (seen.has(r.key)) continue
          seen.add(r.key)
        }
        records.push(r)
      }
    }
    return { records }
  }

  async function run(now: number): Promise<ClaudeLogScan> {
    const dir = root()
    const paths: string[] = []
    let skippedFiles: number
    try {
      skippedFiles = await walk(dir, paths, true)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        files.clear()
        return { records: [], skippedFiles: 0 }
      }
      // unreadable for now: keep what was read
      return { ...collect(now), skippedFiles: 1 }
    }
    const live = new Set<string>()
    for (const path of paths) {
      let st: Stats | undefined
      try {
        st = await stat(path)
        if (!st.isFile() || st.mtimeMs < now - WEEK_MS) continue
        live.add(path)
        let state = files.get(path)
        const s0 = stuck.get(path)
        if (s0 && s0.ino === st.ino && s0.size === st.size && s0.mtimeMs === st.mtimeMs) {
          skippedFiles++
          continue
        }
        stuck.delete(path)
        if (state && state.size === st.size && state.mtimeMs === st.mtimeMs && state.ino === st.ino) continue
        if (!state || st.size < state.offset || state.ino !== st.ino) state = emptyState()
        reads++
        await readNew(path, state, st.size, chunkBytes, maxLine)
        state.size = st.size
        state.mtimeMs = st.mtimeMs
        state.ino = st.ino
        files.set(path, state)
      } catch (err) {
        if (err instanceof LineTooLong && st) stuck.set(path, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs })
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') skippedFiles++
      }
    }
    for (const path of [...files.keys()]) if (!live.has(path)) files.delete(path)
    for (const path of [...stuck.keys()]) if (!live.has(path)) stuck.delete(path)
    // drop what left the week, and the keys with it
    for (const state of files.values()) {
      if (state.records.every((r) => r.at >= now - WEEK_MS)) continue
      state.records = state.records.filter((r) => r.at >= now - WEEK_MS)
      state.keys = new Set(state.records.flatMap((r) => (r.key === undefined ? [] : [r.key])))
    }
    return { ...collect(now), skippedFiles }
  }

  return {
    scan(now) {
      if (!running) running = run(now).finally(() => { running = undefined })
      return running
    },
    fileReads: () => reads,
    cachedRecords: () => [...files.values()].reduce((n, f) => n + f.records.length, 0)
  }
}
