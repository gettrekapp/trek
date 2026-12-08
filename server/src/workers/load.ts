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

/** The load as published and compared: the load average to 0.1, so its small wobbles republish nothing. */
export function publishedLoad(load: ServerLoad): ServerLoad {
  return { ...load, loadavg1: load.loadavg1 === null ? null : Math.round(load.loadavg1 * 10) / 10 }
}

export function serverLoad(projects: Iterable<Project>, platform: NodeJS.Platform = process.platform): ServerLoad {
  return publishedLoad({
    runningAgents: runningAgents(projects),
    loadavg1: platform === 'win32' ? null : loadavg()[0],
    cpus: availableParallelism()
  })
}
