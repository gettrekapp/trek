// Worker servers: Auto placement (spec section 3). The fewest running agents, then the lowest
// load per cpu (an unknown load counts as 0); ties go to the earliest candidate (home is first).
import type { ServerLoad } from '../../../src/shared/model/types'
import { matches, missing as missingOf, type Requirement } from '../../../src/shared/serverLabels.ts'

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

export interface LabelCandidate extends PlacementCandidate {
  /** For the NO_MATCHING_SERVER message */
  name: string
  labels: readonly string[]
  /** Why it can't take the worktree whatever its labels ('offline', 'not accepting', ...); set with eligible false */
  why?: string
}

export type LabelPlacement = { id: string; error?: undefined } | { error: string; missing: Record<string, string[]>; id?: undefined }

/**
 * `requires` placement (server labels L): the eligible candidates with every label, then the Auto rule
 * (pickServer); when none of them has a load yet, the first. No match: the message and, per server id,
 * the requirements it doesn't meet (or [why]).
 */
export function placeWithLabels(candidates: readonly LabelCandidate[], requires: readonly Requirement[]): LabelPlacement {
  const fits = candidates.filter((c) => c.eligible && requires.every((r) => matches(c.labels, r)))
  if (fits.length > 0) return { id: pickServer(fits) ?? fits[0].id }
  const missing: Record<string, string[]> = {}
  const parts: string[] = []
  for (const c of candidates) {
    const lacks = c.why !== undefined ? [c.why] : missingOf(c.labels, requires)
    missing[c.id] = lacks
    parts.push(`${c.name}: ${c.why ?? lacks.map((m) => `no ${m}`).join(', ')}`)
  }
  return { error: `no server has ${requires.map((r) => r.text).join(', ')} (${parts.join('; ')})`, missing }
}
