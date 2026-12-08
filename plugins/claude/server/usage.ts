// The claude plugin's usage hooks (AI usage page): one scan of Claude Code's transcripts serves both
// agents (claude-* models are Claude's, any other model Local's: Claude Code against Ollama or LM
// Studio), and Claude gets the plan limits.
import type { AgentConfig, AgentUsage, AgentUsageLimit } from '../../../src/shared/plugins/agents.ts'
import { summarizeUsage } from '../../../src/shared/plugins/usage.ts'
import { createClaudeLogScanner, type ClaudeLogScanner } from './claudeLogs.ts'
import { fetchClaudeLimits, readClaudeCredentials } from './claudeLimits.ts'

export interface ClaudeUsageDeps {
  scanner: ClaudeLogScanner
  limits(signal?: AbortSignal): Promise<{ limits: AgentUsageLimit[]; note?: string }>
  now(): number
}

type UsageHook = (config: AgentConfig, signal?: AbortSignal) => Promise<AgentUsage>

/** Also behind a provider prefix: 'us.anthropic.claude-…', 'anthropic/claude-…' */
const isClaude = (model: string): boolean => /(^|[./])claude-/.test(model)
const skippedNote = (n: number): string | undefined => (n > 0 ? `${n} log location${n === 1 ? '' : 's'} could not be read` : undefined)
const joined = (...notes: (string | undefined)[]): { note?: string } => {
  const note = notes.filter(Boolean).join(' · ')
  return note ? { note } : {}
}

export function claudeUsageHooks(deps: ClaudeUsageDeps): { claude: UsageHook; local: UsageHook } {
  return {
    claude: async (_config, signal) => {
      const [scan, limits] = await Promise.all([deps.scanner.scan(deps.now()), deps.limits(signal)])
      const records = scan.records.filter((r) => isClaude(r.model))
      return { limits: limits.limits, ...summarizeUsage(records, limits.limits, deps.now()), ...joined(limits.note, skippedNote(scan.skippedFiles)) }
    },
    local: async () => {
      const scan = await deps.scanner.scan(deps.now())
      const records = scan.records.filter((r) => !isClaude(r.model))
      return { limits: [], ...summarizeUsage(records, [], deps.now()), ...joined(skippedNote(scan.skippedFiles)) }
    }
  }
}

/** The hooks on this machine's Claude Code */
export function machineClaudeUsage(): { claude: UsageHook; local: UsageHook } {
  return claudeUsageHooks({
    scanner: createClaudeLogScanner(),
    limits: (signal) => fetchClaudeLimits({ readCredentials: () => readClaudeCredentials(), fetch: (url, init) => globalThis.fetch(url, init), now: Date.now }, signal),
    now: Date.now
  })
}
