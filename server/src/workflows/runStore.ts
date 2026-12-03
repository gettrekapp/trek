// Workflow runs on disk, one file per project (PROTOCOL.md, "Workflows"): apart from the project so
// step records never grow its patches. Every save writes the file (atomically).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RunStatus, WorkflowRun } from '../../../src/shared/model/workflows.ts'
import { MAX_KEPT_RUNS } from '../../../src/shared/model/workflows.ts'
import { writeFileAtomic } from '../../../src/host/atomicWrite.ts'

const SCHEMA = 1
const ACTIVE: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting'])
export const isActive = (r: Pick<WorkflowRun, 'status'>): boolean => ACTIVE.has(r.status)

export class WorkflowRunStore {
  private readonly byProject = new Map<string, WorkflowRun[]>()
  private readonly dir: string
  private readonly log: (message: string) => void

  constructor(dir: string, log: (message: string) => void = (m) => console.error(m)) {
    this.dir = dir
    this.log = log
    mkdirSync(dir, { recursive: true })
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.json')) this.load(f.slice(0, -'.json'.length))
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
        if (parsed?.schema !== SCHEMA || !Array.isArray(parsed.runs)) throw new Error(`unknown schema ${String(parsed?.schema)}`)
        runs = parsed.runs
      } catch (err) {
        const aside = `${file}.bad-${Date.now()}`
        renameSync(file, aside)
        this.log(`[workflows] ${file} was unreadable (${(err as Error).message}); moved to ${aside}`)
      }
    }
    this.byProject.set(projectId, runs)
    return runs
  }

  private write(projectId: string, runs: WorkflowRun[]): void {
    this.byProject.set(projectId, runs)
    writeFileAtomic(this.file(projectId), JSON.stringify({ schema: SCHEMA, runs }) + '\n', 0o600)
  }

  /** Stores the run (new or changed) and drops ended runs past retention */
  save(run: WorkflowRun): void {
    const others = this.load(run.projectId).filter((r) => r.id !== run.id)
    const all = [structuredClone(run), ...others].sort((a, b) => b.startedAt - a.startedAt)
    const endedPerWorkflow = new Map<string, number>()
    const kept = all.filter((r) => {
      if (isActive(r)) return true
      const n = (endedPerWorkflow.get(r.workflowId) ?? 0) + 1
      endedPerWorkflow.set(r.workflowId, n)
      return n <= MAX_KEPT_RUNS
    })
    this.write(run.projectId, kept)
  }

  get(projectId: string, runId: string): WorkflowRun | undefined {
    const r = this.load(projectId).find((x) => x.id === runId)
    return r && structuredClone(r)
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
    rmSync(this.file(projectId), { force: true })
  }
}
