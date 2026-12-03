// What a project's Decide steps can use now (W2a): Jev while the project's decision provider (the
// typesafe plugin) has a key, and the agents with a decide hook that are on there. Shared by the
// workflow env and `workflow.decideStatus`.
import type { DecideAvailability } from '../../../src/shared/workflows/validate.ts'
import type { V2Context } from '../v2.ts'

export type DecideStatusContext = Pick<V2Context, 'projects' | 'plugins' | 'sessions' | 'store'>

export function decideAvailability(ctx: DecideStatusContext, projectId: string): DecideAvailability {
  // NOT_FOUND for an unknown project
  const project = ctx.projects.require(projectId)
  const provider = ctx.plugins?.decisionProvider(projectId) ?? null
  // Optional chains: tests pass partial contexts
  const registry = (ctx.sessions as { agentRegistry?: V2Context['sessions']['agentRegistry'] } | undefined)?.agentRegistry
  const agents = registry ? registry.all().filter((a) => a.decide !== undefined && registry.isOn(projectId, a.id)).map((a) => a.id) : []
  // The project's default agent, else the server's: the one a step with no agent asks, when it can
  const pick = project.settings.llmDefault?.provider ?? (registry ? ctx.store?.llmDefault(registry).provider : undefined)
  return { jev: provider?.available() ?? false, agents, defaultAgent: pick !== undefined && agents.includes(pick) ? pick : null }
}
