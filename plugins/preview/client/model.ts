// The preview plugin's client model (hosted previews P3): pure helpers the store, poll and
// components share — keys, what the chip and the Run menu show, what blocks a deploy, how often a
// branch's status is asked, formatting, settings patches.
import type { PluginRunDot } from '../../../src/shared/plugins/client.ts'
import type { PluginFieldValue, PluginSettingValues } from '../../../src/shared/plugins/manifest.ts'
import type { PreviewAccount, PreviewLogLine, PreviewServiceInfo, PreviewState, PreviewStatus } from '../shared/types.ts'

export const branchKey = (repoId: string, branch: string): string => `${repoId}\u0000${branch}`

export type ChipTone = 'live' | 'sleeping' | 'busy' | 'failed' | 'muted'
export interface ChipView {
  label: string
  tone: ChipTone
  /** A click opens the URL in the browser, or the Preview panel */
  click: 'open' | 'panel'
}

const BUSY: ReadonlySet<PreviewState> = new Set(['creating', 'building'])

export function chipView(status: Pick<PreviewStatus, 'state' | 'url'> | undefined): ChipView | null {
  if (!status || status.state === 'none') return null
  const open = status.url ? 'open' : 'panel'
  switch (status.state) {
    case 'live':
      return { label: 'Preview · Live', tone: 'live', click: open }
    case 'sleeping':
      return { label: 'Preview · Sleeping', tone: 'sleeping', click: open }
    case 'creating':
    case 'building':
      return { label: 'Preview · Building…', tone: 'busy', click: 'panel' }
    case 'failed':
      return { label: 'Preview · Failed', tone: 'failed', click: 'panel' }
    case 'signed-out':
      return { label: 'Preview · Signed out', tone: 'muted', click: 'panel' }
    case 'offline':
      return { label: 'Preview · Offline', tone: 'muted', click: 'panel' }
  }
}

export function panelDot(status: Pick<PreviewStatus, 'state'> | undefined): PluginRunDot | undefined {
  if (!status) return undefined
  if (status.state === 'live') return 'running'
  if (BUSY.has(status.state)) return 'attention'
  if (status.state === 'failed') return 'exited'
  return undefined
}

/** What the panel must ask for before a deploy: an account, or the service and port; null when nothing (or the account isn't known yet) */
export function deployBlocker(account: Pick<PreviewAccount, 'configured'> | null, repoSettings: Readonly<PluginSettingValues>): 'account' | 'service' | null {
  if (account && !account.configured) return 'account'
  const service = typeof repoSettings.service === 'string' ? repoSettings.service.trim() : ''
  const port = repoSettings.port
  if (!service || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 'service'
  return null
}

/** Whether the account read now differs from the one held (the first read isn't a change) */
export function accountChanged(prev: Pick<PreviewAccount, 'configured' | 'url'> | null, next: Pick<PreviewAccount, 'configured' | 'url'>): boolean {
  return prev !== null && (prev.configured !== next.configured || prev.url !== next.url)
}

export const FAST_STATUS_MS = 15_000
export const SLOW_STATUS_MS = 60_000

/** How long after the last ask a branch's status is asked again */
export function statusDelayMs(state: PreviewState | undefined, deploying: boolean): number {
  if (deploying || (state && BUSY.has(state))) return FAST_STATUS_MS
  if (state === undefined) return 0
  return SLOW_STATUS_MS
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function formatAgo(at: number, now = Date.now()): string {
  const s = Math.max(0, now - at) / 1000
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** `u` when it is an http(s) URL (one the window may open or show as a link), else null */
export function safeUrl(u: string | null | undefined): string | null {
  if (typeof u !== 'string' || !u) return null
  try {
    const p = new URL(u).protocol
    return p === 'http:' || p === 'https:' ? u : null
  } catch {
    return null
  }
}

/** Opens an http(s) URL in the browser, away from this window */
export function openUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

interface RepoLike {
  id: string
  worktrees: readonly { id: string; branch?: string; missing: boolean }[]
}

/** A present worktree on the branch, the one the window asks about */
export function worktreeForBranch<R extends RepoLike>(repos: readonly R[], repoId: string, branch: string): R['worktrees'][number] | undefined {
  return repos.find((r) => r.id === repoId)?.worktrees.find((w) => w.branch === branch && !w.missing)
}

/** The values with `patch` over them; undefined in the patch removes that key */
export function patched(values: Readonly<PluginSettingValues>, patch: Readonly<Record<string, PluginFieldValue | undefined>>): PluginSettingValues {
  const out: PluginSettingValues = { ...values }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete out[k]
    else out[k] = v
  }
  return out
}

/** The branch's env lines ('' when none) */
export function branchEnvText(repo: { branchSettings: Readonly<Record<string, Readonly<PluginSettingValues>>> } | undefined, branch: string): string {
  const v = repo && Object.hasOwn(repo.branchSettings, branch) ? repo.branchSettings[branch].env : undefined
  return typeof v === 'string' ? v : ''
}

/**
 * An error from `host.request` (the SDK's ClientError: code, message, details.reason) as the panel
 * shows it: a busy refusal and a missing or rejected key as sentences, anything else the message.
 */
export function errorText(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown; details?: { reason?: unknown } } | null
  if (e && typeof e === 'object') {
    if (e.code === 'CONFLICT' && e.details?.reason === 'busy') {
      const m = typeof e.message === 'string' ? e.message : ''
      return m ? `${m.charAt(0).toUpperCase()}${m.slice(1)}.` : 'Busy: try again in a moment.'
    }
    if (e.code === 'NOT_SIGNED_IN') return 'Trek Cloud rejected the API key, or none is set. Set it in Settings → Plugins → Preview environments.'
    if (typeof e.message === 'string' && e.message) return e.message
  }
  return String(err)
}

/** The most build log lines the panel keeps */
export const MAX_LOG_LINES = 2000

/** The log with `more` after it, its last MAX_LOG_LINES lines; a line whose seq isn't past the last kept one is dropped */
export function appendLog(prev: readonly PreviewLogLine[], more: readonly PreviewLogLine[]): PreviewLogLine[] {
  let last = prev.length ? prev[prev.length - 1].seq : -Infinity
  const fresh: PreviewLogLine[] = []
  for (const line of more) {
    if (line.seq <= last) continue
    fresh.push(line)
    last = line.seq
  }
  const next = prev.concat(fresh)
  return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next
}

/** The service's first published port, the service prompt's default */
export function firstPortOf(services: readonly PreviewServiceInfo[], name: string): number | undefined {
  return services.find((s) => s.name === name)?.ports[0]
}
