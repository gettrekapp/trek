// Worker servers: this server's load for `server.load` and Auto placement.
import { availableParallelism, loadavg } from 'node:os'
import type { Project, ServerLoad, Session } from '../../../src/shared/model/types'

/** Sessions with a live pty that run an agent, across every project. */
export function runningAgents(
  projects: Iterable<Pick<Project, 'globalSessions' | 'repositories'>>,
  isAgent: (s: Session) => boolean
): number {
  let n = 0
  for (const p of projects) {
    for (const s of p.globalSessions) if (s.ptyId && isAgent(s)) n += 1
    for (const r of p.repositories) for (const w of r.worktrees) for (const s of w.sessions) if (s.ptyId && isAgent(s)) n += 1
  }
  return n
}

export function serverLoad(projects: Iterable<Project>, isAgent: (s: Session) => boolean, platform: NodeJS.Platform = process.platform): ServerLoad {
  return {
    runningAgents: runningAgents(projects, isAgent),
    loadavg1: platform === 'win32' ? null : Math.round(loadavg()[0] * 100) / 100,
    cpus: availableParallelism()
  }
}
