// agents.usage (AI usage page): each agent on in a project, asked through its usage hook. Callers at
// the same time share one run per agent and config; an answer is kept USAGE_TTL_MS (the Claude
// endpoint rate-limits quickly), an error is not. Each hook gets USAGE_TIMEOUT_MS, then its signal is
// aborted and it is that agent's error; one agent never holds up or breaks another.
import type { AgentProvider, AgentUsage } from '../../../src/shared/plugins/agents.ts'
import type { AgentUsageEntry } from '../../../src/shared/protocolV2.ts'
import type { ProjectSettings } from '../../../src/shared/model/types'
import type { AgentRegistry } from '../agents/registry.ts'

export const USAGE_TTL_MS = 120_000
export const USAGE_TIMEOUT_MS = 10_000

export interface AgentUsageDeps {
  agents: AgentRegistry
  now(): number
  /** Tests: a shorter limit (the error still names USAGE_TIMEOUT_MS) */
  timeoutMs?: number
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class AgentUsageService {
  private readonly asks = new Map<string, { entry: Promise<AgentUsageEntry>; until: number }>()

  private readonly deps: AgentUsageDeps

  constructor(deps: AgentUsageDeps) {
    this.deps = deps
  }

  async forProject(projectId: string, settings: ProjectSettings | undefined): Promise<{ agents: AgentUsageEntry[] }> {
    const registry = this.deps.agents
    const on = registry.all().filter((agent) => registry.isOn(projectId, agent.id))
    return { agents: await Promise.all(on.map((agent) => this.one(agent, settings))) }
  }

  private one(agent: AgentProvider, settings: ProjectSettings | undefined): Promise<AgentUsageEntry> {
    const base = { provider: agent.id, label: agent.label }
    const usage = agent.usage
    if (!usage) return Promise.resolve(base)
    const config = this.deps.agents.config(agent.id, settings)
    const key = `${agent.id}\n${JSON.stringify(config)}`
    const kept = this.asks.get(key)
    if (kept && kept.until > this.deps.now()) return kept.entry
    const ask = { entry: this.run(base, (signal) => usage.call(agent, config, signal)), until: Infinity }
    this.asks.set(key, ask)
    void ask.entry.then((result) => {
      if (this.asks.get(key) !== ask) return
      if (result.error !== undefined) this.asks.delete(key)
      else ask.until = this.deps.now() + USAGE_TTL_MS
    })
    return ask.entry
  }

  private async run(base: { provider: string; label: string }, usage: (signal: AbortSignal) => Promise<AgentUsage>): Promise<AgentUsageEntry> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`no answer in ${USAGE_TIMEOUT_MS / 1000} s`))
      }, this.deps.timeoutMs ?? USAGE_TIMEOUT_MS)
    })
    try {
      return { ...base, usage: await Promise.race([usage(controller.signal), timeout]) }
    } catch (err) {
      return { ...base, error: `${base.label}'s usage could not be read: ${message(err)}` }
    } finally {
      clearTimeout(timer)
    }
  }
}
