// Workflow runs on disk, one file per project (PROTOCOL.md, "Workflows"): apart from the project so
// step records never grow its patches. Every save writes the file (atomically). Like the history
// store it never throws: an unreadable file is set aside (or, if that fails, the project stays in
// memory only and the file is left alone), and a failed write is logged and keeps the runs in memory.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Finding, RunStatus, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { MAX_KEPT_RUNS } from '../../../src/shared/model/workflows.ts'
import { renameRetrySync, writeFileAtomic } from '../../../src/host/atomicWrite.ts'

const SCHEMA = 1
/** One project's serialized runs, in bytes (UTF-8); past it the oldest ended runs are dropped */
export const MAX_RUN_FILE_BYTES = 16 * 1024 * 1024
/** An ended step's stdout/stderr keep this many trailing characters */
const OUTPUT_TAIL = 4096
const ACTIVE: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting'])
export const isActive = (r: Pick<WorkflowRun, 'status'>): boolean => ACTIVE.has(r.status)

/**
 * W7b: a run's findings after a save: the stored ones first, then the saved copy's new ones (by id). report_finding saves
 * the stored run while a step's loop holds an older copy, which it saves later, so a save never drops one. Nothing
 * removes a finding today; a future clear must write past this merge (save would put the stored ones back)
 */
export function mergeFindings(stored: readonly Finding[], mine: readonly Finding[] | undefined): Finding[] {
  const ids = new Set(stored.map((f) => f.id))
  return [...stored, ...(mine ?? []).filter((f) => !ids.has(f.id))]
}

/** Test seams */
export interface WorkflowRunStoreDeps {
  rename?: (from: string, to: string) => void
  write?: (path: string, text: string, mode: number) => void
  maxFileBytes?: number
}

const endedAt = (r: WorkflowRun): number => r.endedAt ?? r.updatedAt

const isRunShape = (r: unknown): r is WorkflowRun => {
  if (typeof r !== 'object' || r === null) return false
  const x = r as Record<string, unknown>
  return typeof x.id === 'string' && typeof x.projectId === 'string' && typeof x.workflowId === 'string' && typeof x.status === 'string' && typeof x.startedAt === 'number'
}

function trimOutputs(run: WorkflowRun): WorkflowRun {
  for (const step of run.steps ?? []) {
    const out = step.outputs
    if (!out) continue
    for (const key of ['stdout', 'stderr']) {
      const v = out[key]
      if (typeof v === 'string' && v.length > OUTPUT_TAIL) out[key] = '…' + v.slice(-OUTPUT_TAIL)
    }
  }
  return run
}

export class WorkflowRunStore {
  private readonly byProject = new Map<string, WorkflowRun[]>()
  /** Projects whose file could not be read or set aside: kept in memory, the file never written */
  private readonly memoryOnly = new Set<string>()
  private readonly dir: string
  private readonly log: (message: string) => void
  private readonly deps: WorkflowRunStoreDeps

  constructor(dir: string, log: (message: string) => void = (m) => console.error(m), deps: WorkflowRunStoreDeps = {}) {
    this.dir = dir
    this.log = log
    this.deps = deps
    try {
      mkdirSync(dir, { recursive: true })
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        try {
          this.load(decodeURIComponent(f.slice(0, -'.json'.length)))
        } catch (err) {
          this.log(`[workflows] skipped ${f}: ${(err as Error).message}`)
        }
      }
    } catch (err) {
      this.log(`[workflows] could not read ${dir}: ${(err as Error).message}`)
    }
  }

  private file(projectId: string): string {
    return join(this.dir, `${encodeURIComponent(projectId)}.json`)
  }

  private load(projectId: string): WorkflowRun[] {
    const cached = this.byProject.get(projectId)
    if (cached) return cached
    let runs: WorkflowRun[] = []
    const file = this.file(projectId)
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed?.schema !== SCHEMA || !Array.isArray(parsed.runs)) {
          throw new Error(typeof parsed?.schema === 'number' && parsed.schema > SCHEMA ? `newer schema ${parsed.schema}` : `unknown schema ${String(parsed?.schema)}`)
        }
        runs = parsed.runs.filter(isRunShape)
        if (runs.length !== parsed.runs.length) this.log(`[workflows] ${file}: dropped ${parsed.runs.length - runs.length} malformed run(s)`)
      } catch (err) {
        const aside = `${file}.bad-${Date.now()}`
        try {
          renameRetrySync(file, aside, this.deps.rename ? { rename: this.deps.rename } : {})
          const why = (err as Error).message
          this.log(why.startsWith('newer schema') ? `[workflows] ${file}: ${why}; set aside as ${aside}` : `[workflows] ${file} was unreadable (${why}); set aside as ${aside}`)
        } catch (renameErr) {
          this.memoryOnly.add(projectId)
          this.log(`[workflows] ${file} was unreadable (${(err as Error).message}) and could not be set aside (${(renameErr as Error).message}); kept in memory only`)
        }
      }
    }
    this.byProject.set(projectId, runs)
    return runs
  }

  private write(projectId: string, runs: WorkflowRun[]): void {
    this.byProject.set(projectId, runs)
    if (this.memoryOnly.has(projectId)) return
    try {
      const text = JSON.stringify({ schema: SCHEMA, runs }) + '\n'
      ;(this.deps.write ?? writeFileAtomic)(this.file(projectId), text, 0o600)
    } catch (err) {
      this.log(`[workflows] could not write ${this.file(projectId)}: ${(err as Error).message}; runs kept in memory`)
    }
  }

  /** Stores the run (new or changed) and drops ended runs past retention. Never throws. */
  save(run: WorkflowRun): void {
    try {
      const mine = structuredClone(run)
      const loaded = this.load(run.projectId)
      // W7b: keep the findings reported since the caller read its copy
      const stored = loaded.find((r) => r.id === run.id)
      if (stored?.findings?.length) mine.findings = mergeFindings(stored.findings, mine.findings)
      if (!isActive(mine)) trimOutputs(mine)
      const others = loaded.filter((r) => r.id !== run.id)
      const all = [mine, ...others].sort((a, b) => b.startedAt - a.startedAt)
      // Ended runs are ranked by when they ended, newest first; the run being saved always stays
      const endedNewest = all.filter((r) => !isActive(r)).sort((a, b) => endedAt(b) - endedAt(a))
      const perWorkflow = new Map<string, number>()
      const drop = new Set<WorkflowRun>()
      for (const r of endedNewest) {
        const n = (perWorkflow.get(r.workflowId) ?? 0) + 1
        perWorkflow.set(r.workflowId, n)
        if (n > MAX_KEPT_RUNS && r !== mine) drop.add(r)
      }
      let kept = all.filter((r) => !drop.has(r))
      const limit = this.deps.maxFileBytes ?? MAX_RUN_FILE_BYTES
      let bytes = Buffer.byteLength(JSON.stringify(kept))
      for (const r of [...endedNewest].reverse()) {
        if (bytes <= limit) break
        if (r === mine || !kept.includes(r)) continue
        bytes -= Buffer.byteLength(JSON.stringify(r)) + 1
        kept = kept.filter((x) => x !== r)
      }
      this.write(run.projectId, kept)
    } catch (err) {
      this.log(`[workflows] could not save run ${run.id}: ${(err as Error).message}`)
    }
  }

  get(projectId: string, runId: string): WorkflowRun | undefined {
    const r = this.load(projectId).find((x) => x.id === runId)
    return r && structuredClone(r)
  }

  /** W7b: a copy of one run's findings only (cheaper than get's whole run); undefined when the run or its findings are missing */
  findings(projectId: string, runId: string): Finding[] | undefined {
    const f = this.load(projectId).find((x) => x.id === runId)?.findings
    return f && structuredClone(f)
  }

  /** Run handling: a copy of one run's notes only; undefined when the run or its notes are missing */
  notes(projectId: string, runId: string): string[] | undefined {
    const n = this.load(projectId).find((x) => x.id === runId)?.notes
    return n && [...n]
  }

  /** Newest first; one workflow's, or the project's */
  list(projectId: string, workflowId?: string): WorkflowRun[] {
    return this.load(projectId).filter((r) => workflowId === undefined || r.workflowId === workflowId).map((r) => structuredClone(r))
  }

  /** Every queued, running or waiting run on this server, oldest first */
  active(): WorkflowRun[] {
    return [...this.byProject.values()].flat().filter(isActive).sort((a, b) => a.startedAt - b.startedAt).map((r) => structuredClone(r))
  }

  removeWorkflow(projectId: string, workflowId: string): void {
    this.write(projectId, this.load(projectId).filter((r) => r.workflowId !== workflowId))
  }

  removeProject(projectId: string): void {
    this.byProject.delete(projectId)
    if (this.memoryOnly.has(projectId)) return
    try {
      rmSync(this.file(projectId), { force: true })
    } catch (err) {
      this.log(`[workflows] could not remove ${this.file(projectId)}: ${(err as Error).message}`)
    }
  }
}
