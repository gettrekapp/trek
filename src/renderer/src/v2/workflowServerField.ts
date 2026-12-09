// Worker servers 2c-1: the workflow editor's Create worktree Server select and Needs labels field. Pure.
import type { WorkerEntry, WorkerStatus } from '../../../shared/model/types.ts'

export interface ServerOption {
  value: string
  label: string
}

/** Home (stored as no server), Auto, then each worker by name (offline marked); a stored id not listed stays choosable */
export function createWorktreeServerOptions(project: { workers?: WorkerEntry[]; workerStatus?: Record<string, WorkerStatus> }, current: string): ServerOption[] {
  const workers = project.workers ?? []
  const out: ServerOption[] = [{ value: '', label: 'Home' }, { value: 'auto', label: 'Auto' }]
  for (const w of workers) out.push({ value: w.id, label: project.workerStatus?.[w.id]?.state === 'connected' ? w.name : `${w.name} (offline)` })
  if (current !== '' && current !== 'home' && current !== 'auto' && !workers.some((w) => w.id === current)) out.push({ value: current, label: `${current} (not in this project)` })
  return out
}

/** Server shows on a home that runs workflows on workers when the project has workers or the step sets either field */
export function showServerFields(
  features: { workerWorkflows: boolean; serverLabels: boolean },
  project: { workers?: WorkerEntry[] },
  config: Record<string, unknown>
): { server: boolean; requires: boolean } {
  const set = (typeof config.server === 'string' && config.server !== '') || (Array.isArray(config.requires) && config.requires.length > 0)
  const server = features.workerWorkflows && ((project.workers?.length ?? 0) > 0 || set)
  return { server, requires: server && features.serverLabels }
}
