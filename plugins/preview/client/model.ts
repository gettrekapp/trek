// The preview plugin's client model (hosted previews P3): pure helpers the store, poll and
// components share — keys, what the chip and the Run menu show, what blocks a deploy, how often a
// branch's status is asked, formatting, settings patches.
import type { PluginRunDot } from '../../../src/shared/plugins/client.ts'
import type { PluginFieldValue, PluginSettingValues } from '../../../src/shared/plugins/manifest.ts'
import type { PreviewAccount, PreviewState, PreviewStatus } from '../shared/types.ts'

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
  if (!service || port === undefined || port === null || port === '') return 'service'
  return null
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
