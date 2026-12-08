// agents.usage (AI usage page): each agent on in a project, asked through its usage hook. Callers at
// the same time share one run per agent and config; an answer is kept USAGE_TTL_MS (the Claude
// endpoint rate-limits quickly), an error is not, except that while a timed-out run has not settled
// callers get its timeout error (one run per agent until it settles), for at most 2 x USAGE_TTL_MS
// from its start: then a new call replaces it with a fresh run. Each hook gets USAGE_TIMEOUT_MS,
// then its signal is aborted and it is that agent's error; one agent never holds up or breaks another.
import type { AgentProvider } from '../../../src/shared/plugins/agents.ts'
import type { AgentUsageEntry } from '../../../src/shared/protocolV2.ts'
import type { ProjectSettings } from '../../../src/shared/model/types'
import type { AgentRegistry } from '../agents/registry.ts'
import { normalizeUsage } from './normalizeUsage.ts'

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
  private readonly asks = new Map<string, { entry: Promise<AgentUsageEntry>; until: number; started: number }>()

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
    // Kept (until) or still running (until Infinity, even after the time limit: one run per key until the hook
    // itself settles, but not past 2 x USAGE_TTL_MS from its start)
    const now = this.deps.now()
    const kept = this.asks.get(key)
    if (kept && kept.until > now && (kept.until !== Infinity || now - kept.started < 2 * USAGE_TTL_MS)) return kept.entry
    const run = this.run(base, (signal) => usage.call(agent, config, signal))
    const ask = { entry: run.entry, until: Infinity, started: now }
    this.asks.set(key, ask)
    void Promise.all([run.entry, run.settled]).then(([result]) => {
      if (this.asks.get(key) !== ask) return
      if (result.error !== undefined) this.asks.delete(key)
      else ask.until = this.deps.now() + USAGE_TTL_MS
    })
    return ask.entry
  }

  /** `entry`: the answer or the error (at the latest at the time limit); `settled`: when the hook itself has finished */
  private run(base: { provider: string; label: string }, usage: (signal: AbortSignal) => Promise<unknown>): { entry: Promise<AgentUsageEntry>; settled: Promise<void> } {
    const controller = new AbortController()
    const hook = (async () => usage(controller.signal))()
    const settled = hook.then(() => undefined, () => undefined)
    const failed = (reason: string): AgentUsageEntry => ({ ...base, error: `${base.label}'s usage could not be read: ${reason}` })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`no answer in ${USAGE_TIMEOUT_MS / 1000} s`))
      }, this.deps.timeoutMs ?? USAGE_TIMEOUT_MS)
    })
    const entry = (async (): Promise<AgentUsageEntry> => {
      try {
        const clean = normalizeUsage(await Promise.race([hook, timeout]))
        return { ...(clean ? { ...base, usage: clean } : failed('the plugin returned no usage')), checkedAt: new Date(this.deps.now()).toISOString() }
      } catch (err) {
        return { ...failed(message(err)), checkedAt: new Date(this.deps.now()).toISOString() }
      } finally {
        clearTimeout(timer)
      }
    })()
    return { entry, settled }
  }
}
