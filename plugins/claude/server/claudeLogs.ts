// Claude Code's transcripts as usage records (AI usage page): every
// $CLAUDE_CONFIG_DIR/projects/**/*.jsonl (default ~/.claude/projects, subagents' files included)
// changed in the last week. Claude Code writes one line per content block, each with the reply's
// usage, and copies replies into a resumed session's file: a reply counts once, by message id and
// request id. Files are read incrementally: a grown file from the last complete line read.
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WEEK_MS, type UsageRecord } from '../../../src/shared/agentUsage.ts'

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
  /** Bytes read: up to the last complete line */
  offset: number
  records: ClaudeRecord[]
}

export interface ClaudeLogScan {
  records: ClaudeRecord[]
  /** Files that could not be read this time */
  skippedFiles: number
}

const NEWLINE = 0x0a

async function readFrom(path: string, from: number, to: number): Promise<{ text: string; consumed: number }> {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(to - from)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, from)
    const last = buffer.subarray(0, bytesRead).lastIndexOf(NEWLINE)
    if (last < 0) return { text: '', consumed: 0 }
    return { text: buffer.subarray(0, last).toString('utf8'), consumed: last + 1 }
  } finally {
    await file.close()
  }
}

export interface ClaudeLogScanner {
  /** Every reply of the last week; callers at the same time share one scan */
  scan(now: number): Promise<ClaudeLogScan>
}

export function createClaudeLogScanner(root: () => string = () => claudeProjectsRoot()): ClaudeLogScanner {
  const files = new Map<string, FileState>()
  let running: Promise<ClaudeLogScan> | undefined

  async function run(now: number): Promise<ClaudeLogScan> {
    const dir = root()
    let names: string[]
    try {
      names = (await readdir(dir, { recursive: true })).filter((n) => n.endsWith('.jsonl'))
    } catch {
      files.clear()
      return { records: [], skippedFiles: 0 }
    }
    let skippedFiles = 0
    const live = new Set<string>()
    for (const name of names) {
      const path = join(dir, name)
      try {
        const st = await stat(path)
        if (!st.isFile() || st.mtimeMs < now - WEEK_MS) continue
        live.add(path)
        let state = files.get(path)
        if (state && state.size === st.size && state.mtimeMs === st.mtimeMs) continue
        if (!state || st.size < state.offset) state = { size: 0, mtimeMs: 0, offset: 0, records: [] }
        const { text, consumed } = await readFrom(path, state.offset, st.size)
        for (const l of text.split('\n')) {
          const r = claudeRecord(l)
          if (r) state.records.push(r)
        }
        files.set(path, { size: st.size, mtimeMs: st.mtimeMs, offset: state.offset + consumed, records: state.records })
      } catch {
        skippedFiles++
      }
    }
    for (const path of files.keys()) if (!live.has(path)) files.delete(path)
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
    return { records, skippedFiles }
  }

  return {
    scan(now) {
      if (!running) running = run(now).finally(() => { running = undefined })
      return running
    }
  }
}
