// Worker servers 2c-2a: PR and ticket trigger events for a worker's row while that worker is offline. Held in memory per
// (project, workflow, worktree), the newest replacing the one before; the trigger router releases them when the worker
// is back and drops them when their workflow is off or gone or their row has left the combined view. Each step writes a
// line on the workflow's history. Only marks (no trigger fields) go to disk, so a restarted home can say what it lost.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RunBy, RunSubject, RunTriggerFields } from '../../../src/shared/model/workflows.ts'

/** What a held event is about: its history lines' words and subject */
export interface HeldMark {
  projectId: string
  workflowId: string
  workflowName: string
  worktreeId: string
  repoId: string
  branch: string
  workerId: string
  workerName: string
  /** "PR event" or "ticket event" */
  what: string
}

/** The start it will make: engine.start's subject, trigger fields and starter */
export interface HeldEvent extends HeldMark {
  subject: RunSubject
  fields: RunTriggerFields
  by: RunBy
  /** A ticket event's ticket: its loop guard counts the start when it is released */
  ticketId?: string
}

export interface HeldEventsDeps {
  /** One history line on the event's workflow (server.ts: recordHeldLine) */
  line(mark: HeldMark, text: string): void
  /** Where the marks are kept across a restart; absent: nowhere (tests) */
  marks?: { load(): HeldMark[]; save(marks: HeldMark[]): void }
}

const MARK_FIELDS = ['projectId', 'workflowId', 'workflowName', 'worktreeId', 'repoId', 'branch', 'workerId', 'workerName', 'what'] as const

function markOf(e: HeldMark): HeldMark {
  const out = {} as Record<(typeof MARK_FIELDS)[number], string>
  for (const k of MARK_FIELDS) out[k] = e[k]
  return out
}

const keyOf = (e: Pick<HeldMark, 'projectId' | 'workflowId' | 'worktreeId'>): string => JSON.stringify([e.projectId, e.workflowId, e.worktreeId])

export class HeldEvents {
  private readonly deps: HeldEventsDeps
  private readonly held = new Map<string, HeldEvent>()

  constructor(deps: HeldEventsDeps) {
    this.deps = deps
  }

  /** Holds `e`, replacing the one held for its (project, workflow, worktree); the waiting line only when none was */
  hold(e: HeldEvent): void {
    const key = keyOf(e)
    const had = this.held.has(key)
    this.held.set(key, e)
    this.save()
    if (!had) this.deps.line(e, `${e.what} for ${e.branch} waiting for ${e.workerName}`)
  }

  /** The project's held events, in the order they were first held */
  list(projectId: string): HeldEvent[] {
    return [...this.held.values()].filter((e) => e.projectId === projectId)
  }

  /** Started: out, with its line */
  release(e: HeldEvent): void {
    if (!this.held.delete(keyOf(e))) return
    this.save()
    this.deps.line(e, `${e.what} for ${e.branch} started`)
  }

  /** Not started: out, with why */
  drop(e: HeldEvent, why: string): void {
    if (!this.held.delete(keyOf(e))) return
    this.save()
    this.deps.line(e, `Held ${e.what} for ${e.branch} dropped: ${why}`)
  }

  /** A deleted project: its events go, with no lines (its history goes with it) */
  forgetProject(projectId: string): void {
    let changed = false
    for (const [key, e] of [...this.held]) {
      if (e.projectId !== projectId) continue
      this.held.delete(key)
      changed = true
    }
    if (changed) this.save()
  }

  /** At start, before anything is held: each event the last run held is lost; one line each, then the marks go */
  recover(): void {
    const marks = this.deps.marks
    if (!marks) return
    const lost = marks.load()
    if (lost.length === 0) return
    for (const m of lost) this.deps.line(m, `Held ${m.what} for ${m.branch} dropped: home restarted`)
    try {
      marks.save([])
    } catch (err) {
      console.error(`[workflows] held events: ${(err as Error).message}`)
    }
  }

  size(): number {
    return this.held.size
  }

  private save(): void {
    try {
      this.deps.marks?.save([...this.held.values()].map(markOf))
    } catch (err) {
      console.error(`[workflows] held events: ${(err as Error).message}`)
    }
  }
}

/**
 * The marks file (server.ts: next to the runs directory, never inside it: the run store reads every *.json there).
 * A missing, unreadable or malformed file is no marks; an empty list removes the file
 */
export function heldMarkFile(path: string): { load(): HeldMark[]; save(marks: HeldMark[]): void } {
  return {
    load() {
      let raw: unknown
      try {
        raw = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return []
      }
      if (!Array.isArray(raw)) return []
      return raw.filter((m): m is HeldMark => typeof m === 'object' && m !== null && MARK_FIELDS.every((k) => typeof (m as Record<string, unknown>)[k] === 'string')).map(markOf)
    },
    save(marks) {
      if (marks.length === 0) {
        if (existsSync(path)) rmSync(path, { force: true })
        return
      }
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(marks))
      renameSync(tmp, path)
    }
  }
}
