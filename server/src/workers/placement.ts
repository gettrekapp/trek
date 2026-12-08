// Worker servers: Auto placement (spec section 3). The fewest running agents, then the lowest
// load per cpu (an unknown load counts as 0); ties go to the earliest candidate (home is first).
import type { ServerLoad } from '../../../src/shared/model/types'

export interface PlacementCandidate {
  id: string
  /** Absent: not known yet, so not a candidate */
  load?: ServerLoad
  /** Connected, accepting and holding the repository (home always is) */
  eligible: boolean
}

/** The winning id, or undefined when no candidate is eligible with a known load; callers fall back to 'home'. */
export function pickServer(candidates: readonly PlacementCandidate[]): string | undefined {
  let best: { id: string; agents: number; perCpu: number } | undefined
  for (const c of candidates) {
    if (!c.eligible || !c.load) continue
    const perCpu = (c.load.loadavg1 ?? 0) / Math.max(1, c.load.cpus)
    const agents = c.load.runningAgents
    if (!best || agents < best.agents || (agents === best.agents && perCpu < best.perCpu)) best = { id: c.id, agents, perCpu }
  }
  return best?.id
}
