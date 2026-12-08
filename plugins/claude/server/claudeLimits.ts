// Claude's plan limits (AI usage page): the endpoint behind Claude Code's /usage, asked with Claude
// Code's own sign-in, read from the macOS Keychain ("Claude Code-credentials") or
// $CLAUDE_CONFIG_DIR/.credentials.json (~/.claude). Trek never refreshes or writes the token: a
// refresh rotates it and could sign Claude Code out. An expired token asks the user to open Claude
// Code, which refreshes it. No stored sign-in at all (an API key, or never signed in) has no limits and no note.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentUsageLimit } from '../../../src/shared/plugins/agents.ts'
import { FIVE_HOURS_MS, WEEK_MS } from '../../../src/shared/plugins/usage.ts'

export const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
export const SIGN_IN_NOTE = 'Open Claude Code to refresh its sign-in'

/** What readClaudeCredentials found: the JSON text, nothing, or the Keychain not answering in time */
export type ClaudeCredentials = string | undefined | { timedOut: true }

export const KEYCHAIN_NOTE = "Plan limits could not be read: the Keychain did not answer (allow access for Trek's server)"

type Run = (file: string, args: string[], options: { timeout: number }, cb: (err: (Error & { killed?: boolean }) | null, stdout: string) => void) => unknown

/** Claude Code's stored credentials as JSON text; undefined when there are none; { timedOut } when `security` was killed waiting (an access prompt) */
export function readClaudeCredentials(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, run: Run = execFile as Run): Promise<ClaudeCredentials> {
  const fromFile = (): Promise<string | undefined> =>
    readFile(join(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), '.credentials.json'), 'utf8').catch(() => undefined)
  if (platform !== 'darwin') return fromFile()
  return new Promise((resolve) => {
    run('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 }, (err, stdout) => {
      if (err?.killed) resolve({ timedOut: true })
      else if (err || !stdout.trim()) resolve(fromFile())
      else resolve(stdout.trim())
    })
  })
}

/** The stored OAuth access token and whether it has expired; undefined when no sign-in is stored */
function storedToken(credentials: string | undefined, now: number): { token: string; expired: boolean } | undefined {
  if (!credentials) return undefined
  try {
    const o = JSON.parse(credentials)?.claudeAiOauth
    if (typeof o?.accessToken !== 'string' || !o.accessToken) return undefined
    return { token: o.accessToken, expired: typeof o.expiresAt === 'number' && o.expiresAt <= now }
  } catch {
    return undefined
  }
}

/** The OAuth access token, while it has not expired */
export function accessToken(credentials: string | undefined, now: number): string | undefined {
  const stored = storedToken(credentials, now)
  return stored && !stored.expired ? stored.token : undefined
}

const percent = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
const iso = (x: unknown): string | undefined => {
  if (typeof x !== 'string') return undefined
  const t = Date.parse(x)
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined
}

const GROUPS: Record<string, { label: string; windowMs: number }> = {
  five_hour: { label: '5-hour', windowMs: FIVE_HOURS_MS },
  session: { label: '5-hour', windowMs: FIVE_HOURS_MS },
  weekly: { label: 'Weekly', windowMs: WEEK_MS },
  seven_day: { label: 'Weekly', windowMs: WEEK_MS }
}

const LEGACY: [key: string, label: string, windowMs: number][] = [
  ['five_hour', '5-hour', FIVE_HOURS_MS],
  ['seven_day', 'Weekly', WEEK_MS],
  ['seven_day_opus', 'Weekly · Opus', WEEK_MS],
  ['seven_day_sonnet', 'Weekly · Sonnet', WEEK_MS]
]

const titleCase = (s: string): string => {
  const words = s.replace(/_/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function limit(label: string, usedPercent: number, resetsAt: string | undefined, windowMs: number | undefined): AgentUsageLimit {
  return { label, usedPercent, ...(resetsAt ? { resetsAt } : {}), ...(windowMs ? { windowMs } : {}) }
}

/** The endpoint's reply as limits: its `limits` array, else the legacy keys */
export function parseClaudeLimits(body: unknown): AgentUsageLimit[] {
  if (!body || typeof body !== 'object') return []
  const b = body as Record<string, any>
  if (Array.isArray(b.limits) && b.limits.length > 0) {
    const out: AgentUsageLimit[] = []
    for (const e of b.limits) {
      const used = percent(e?.percent_precise) ?? percent(e?.percent)
      if (used === undefined || typeof e.group !== 'string') continue
      const group = GROUPS[e.group]
      const model = typeof e.scope?.model?.display_name === 'string' ? e.scope.model.display_name : undefined
      const base = group?.label ?? titleCase(e.group)
      out.push(limit(model ? `${base} · ${model}` : base, used, iso(e.resets_at), group?.windowMs))
    }
    return out
  }
  const out: AgentUsageLimit[] = []
  for (const [key, label, windowMs] of LEGACY) {
    const used = percent(b[key]?.utilization)
    if (used !== undefined) out.push(limit(label, used, iso(b[key].resets_at), windowMs))
  }
  return out
}

export interface ClaudeLimitsDeps {
  readCredentials(): Promise<ClaudeCredentials>
  fetch: (url: string, init: { headers: Record<string, string>; redirect: 'error'; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
  now(): number
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export async function fetchClaudeLimits(deps: ClaudeLimitsDeps, signal?: AbortSignal): Promise<{ limits: AgentUsageLimit[]; note?: string }> {
  const credentials = await deps.readCredentials().catch(() => undefined)
  if (typeof credentials === 'object') return { limits: [], note: KEYCHAIN_NOTE }
  const stored = storedToken(credentials, deps.now())
  // No stored sign-in (an API-key user, or Claude Code never signed in): nothing to fix, so no note
  if (!stored) return { limits: [] }
  if (stored.expired) return { limits: [], note: SIGN_IN_NOTE }
  const token = stored.token
  let res: Awaited<ReturnType<ClaudeLimitsDeps['fetch']>>
  try {
    res = await deps.fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
      redirect: 'error',
      ...(signal ? { signal } : {})
    })
  } catch (err) {
    return { limits: [], note: `Plan limits could not be read: ${message(err)}` }
  }
  if (res.status === 401 || res.status === 403) return { limits: [], note: SIGN_IN_NOTE }
  if (!res.ok) return { limits: [], note: `Plan limits could not be read: HTTP ${res.status}` }
  try {
    return { limits: parseClaudeLimits(await res.json()) }
  } catch {
    return { limits: [], note: 'Plan limits could not be read: an unexpected reply' }
  }
}
