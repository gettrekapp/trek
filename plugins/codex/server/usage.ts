// Codex's usage (AI usage page), from its rollouts under $CODEX_HOME/sessions (~/.codex/sessions)
// changed in the last week: each `token_count` event's last_token_usage with the model of the
// `turn_context` before it, and the newest event's rate_limits (primary and secondary windows).
// Codex's input count includes cached input: that part is a cache read. Not yet checked against a
// real Codex install (2026-12-08): the parser skips what it does not recognise. Also unverified:
// whether output_tokens already includes reasoning_output_tokens, and whether a resumed or forked
// session replays earlier token_count events into its new file (that would double-count across files).
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentConfig, AgentUsage, AgentUsageLimit } from '../../../src/shared/plugins/agents.ts'
import { WEEK_MS, summarizeUsage, type UsageRecord } from '../../../src/shared/agentUsage.ts'
import { codexSessionsRoot } from './discovery.ts'

const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
const nonNegative = (x: unknown): number => Math.max(0, num(x) ?? 0)

export function windowLabel(minutes: number | undefined): string {
  if (minutes === undefined) return 'Limit'
  if (minutes === 300) return '5-hour'
  if (minutes === 10080) return 'Weekly'
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`
  if (minutes % 60 === 0) return `${minutes / 60}-hour`
  return `${minutes}-minute`
}

/** One rate-limit window as a limit; `at`: its event's time */
export function codexLimit(w: unknown, at: number): AgentUsageLimit | null {
  if (!w || typeof w !== 'object') return null
  const v = w as Record<string, unknown>
  const used = num(v.used_percent)
  if (used === undefined) return null
  const minutes = num(v.window_minutes)
  let reset: number | undefined
  if (typeof v.resets_at === 'number') reset = v.resets_at > 1e11 ? v.resets_at : v.resets_at * 1000
  else if (typeof v.resets_at === 'string') reset = Date.parse(v.resets_at)
  else if (num(v.resets_in_seconds) !== undefined) reset = at + (v.resets_in_seconds as number) * 1000
  return {
    label: windowLabel(minutes),
    usedPercent: used,
    ...(reset !== undefined && Number.isFinite(reset) && Math.abs(reset) <= 8.64e15 ? { resetsAt: new Date(reset).toISOString() } : {}),
    ...(minutes && minutes > 0 ? { windowMs: minutes * 60_000 } : {})
  }
}

export interface CodexRollout {
  records: UsageRecord[]
  /** The newest rate limits in the file */
  limits?: { at: number; limits: AgentUsageLimit[] }
}

export function parseCodexRollout(text: string): CodexRollout {
  let model = 'unknown'
  let lastTotal: number | undefined
  const records: UsageRecord[] = []
  let limits: CodexRollout['limits']
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let v: any
    try {
      v = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(v?.timestamp)
    if (v?.type === 'turn_context' && typeof v.payload?.model === 'string') model = v.payload.model
    if (v?.type !== 'event_msg' || v.payload?.type !== 'token_count' || !Number.isFinite(at)) continue
    const info = v.payload.info
    const u = info?.last_token_usage
    const total = num(info?.total_token_usage?.total_tokens)
    if (u && (total === undefined || total !== lastTotal)) {
      const cached = nonNegative(u.cached_input_tokens)
      if (cached === 0 && nonNegative(u.input_tokens) === 0 && nonNegative(u.output_tokens) === 0) {
        if (total !== undefined) lastTotal = total
        continue
      }
      records.push({ at, model, input: Math.max(0, nonNegative(u.input_tokens) - cached), output: nonNegative(u.output_tokens), cacheWrite: 0, cacheRead: cached })
    }
    if (total !== undefined) lastTotal = total
    const rl = v.payload.rate_limits
    if (rl) {
      const found = [codexLimit(rl.primary, at), codexLimit(rl.secondary, at)].filter((l): l is AgentUsageLimit => l !== null)
      if (found.length > 0 && (!limits || at >= limits.at)) limits = { at, limits: found }
    }
  }
  return { records, ...(limits ? { limits } : {}) }
}

const DAY_MS = 86_400_000

/** When the date folder named by `parts` (YYYY, YYYY/MM, YYYY/MM/DD) ends; Infinity for any other folder, which is walked */
function dateFolderEnd(parts: string[]): number {
  const [y, m, d] = parts
  if (parts.length > 3 || !/^\d{4}$/.test(y)) return Infinity
  if (parts.length === 1) return Date.UTC(+y + 1, 0, 1)
  if (!/^\d{2}$/.test(m) || +m < 1 || +m > 12) return Infinity
  if (parts.length === 2) return Date.UTC(+y, +m, 1)
  if (!/^\d{2}$/.test(d)) return Infinity
  return Date.UTC(+y, +m - 1, +d + 1)
}

/** A limit that has reset, whose window has ended, or (with neither known) whose event is over 5 hours old */
function staleLimit(l: AgentUsageLimit, at: number, now: number): boolean {
  if (l.resetsAt !== undefined) return Date.parse(l.resetsAt) <= now
  if (l.windowMs !== undefined) return at + l.windowMs <= now
  return at + 5 * 3_600_000 <= now
}

export interface CodexScan {
  records: UsageRecord[]
  limits: AgentUsageLimit[]
  skippedFiles: number
}

/** A rollout bigger than this is not read (counted as skipped) */
export const MAX_ROLLOUT_BYTES = 64 * 1024 * 1024

interface CachedRollout {
  size: number
  mtimeMs: number
  ino: number
  parsed: CodexRollout
}

export function createCodexScanner(
  root: () => string = codexSessionsRoot,
  opts: { maxFileBytes?: number } = {}
): { scan(now: number): Promise<CodexScan> } {
  const maxBytes = opts.maxFileBytes ?? MAX_ROLLOUT_BYTES
  const files = new Map<string, CachedRollout>()
  let running: Promise<CodexScan> | undefined

  /** The .jsonl files under `dir` (`parts`: the YYYY/MM/DD names above it); an unreadable folder is one skipped file */
  async function walk(dir: string, out: string[], parts: string[], now: number): Promise<number> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (parts.length === 0) throw err
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 0 : 1
    }
    let skipped = 0
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        const next = [...parts, entry.name]
        if (dateFolderEnd(next) < now - WEEK_MS - DAY_MS) continue
        skipped += await walk(path, out, next, now)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path)
    }
    return skipped
  }

  /** Each file's records from the last week only, and the newest limits */
  function collect(now: number, skippedFiles: number): CodexScan {
    const from = now - WEEK_MS
    const records: UsageRecord[] = []
    let newest: CodexRollout['limits']
    for (const entry of files.values()) {
      entry.parsed.records = entry.parsed.records.filter((r) => r.at >= from)
      records.push(...entry.parsed.records)
      const l = entry.parsed.limits
      if (l && (!newest || l.at > newest.at)) newest = l
    }
    return { records, limits: (newest?.limits ?? []).filter((l) => !staleLimit(l, newest!.at, now)), skippedFiles }
  }

  async function run(now: number): Promise<CodexScan> {
    const paths: string[] = []
    let skippedFiles: number
    try {
      skippedFiles = await walk(root(), paths, [], now)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        files.clear()
        return { records: [], limits: [], skippedFiles: 0 }
      }
      return collect(now, 1)
    }
    const live = new Set<string>()
    for (const path of paths) {
      try {
        const st = await stat(path)
        if (!st.isFile() || st.mtimeMs < now - WEEK_MS) continue
        if (st.size > maxBytes) {
          skippedFiles++
          continue
        }
        live.add(path)
        const kept = files.get(path)
        if (kept && kept.size === st.size && kept.mtimeMs === st.mtimeMs && kept.ino === st.ino) continue
        files.set(path, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, parsed: parseCodexRollout(await readFile(path, 'utf8')) })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') skippedFiles++
      }
    }
    for (const path of [...files.keys()]) if (!live.has(path)) files.delete(path)
    return collect(now, skippedFiles)
  }

  return {
    scan(now) {
      if (!running) running = run(now).finally(() => { running = undefined })
      return running
    }
  }
}

export function codexUsageHook(scanner = createCodexScanner(), now: () => number = Date.now): (config: AgentConfig) => Promise<AgentUsage> {
  return async () => {
    const scan = await scanner.scan(now())
    const n = scan.skippedFiles
    return {
      limits: scan.limits,
      ...summarizeUsage(scan.records, scan.limits, now()),
      ...(n > 0 ? { note: `${n} log location${n === 1 ? '' : 's'} could not be read` } : {})
    }
  }
}
