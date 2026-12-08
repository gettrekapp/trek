// Worker servers: this server's load for `server.load` and Auto placement.
import { availableParallelism, loadavg } from 'node:os'
import type { Project, ServerLoad } from '../../../src/shared/model/types'

/** Sessions with a live pty (every v2 session runs an agent), across every project. */
export function runningAgents(projects: Iterable<Pick<Project, 'globalSessions' | 'repositories'>>): number {
  let n = 0
  for (const p of projects) {
    for (const s of p.globalSessions) if (s.ptyId) n += 1
    for (const r of p.repositories) for (const w of r.worktrees) for (const s of w.sessions) if (s.ptyId) n += 1
  }
  return n
}

export function serverLoad(projects: Iterable<Project>, platform: NodeJS.Platform = process.platform): ServerLoad {
  return {
    runningAgents: runningAgents(projects),
    loadavg1: platform === 'win32' ? null : Math.round(loadavg()[0] * 100) / 100,
    cpus: availableParallelism()
  }
}
