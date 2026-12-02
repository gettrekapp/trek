// The phone's Simulator screen (iOS Simulator S5), the pure part: whether the worktree screen shows the Simulator
// row, how a page request goes on the wire (the desktop column's methods, params and timeouts: plugins/sim/client/
// api.ts), the header's one button, which of the app connection's events go to the page, the worktree's project
// device, and when the app counts as gone. node --test covers it (scripts/simMobile.test.mjs).
import { pluginEnabled, type PluginPresence, type ProjectPluginSettings, type Repository } from '../shared.ts'
import { BOOT_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from '../../../../plugins/sim/client/api.ts'
import { projectDeviceOf } from '../../../../plugins/sim/client/devices.ts'
import type { AppMessage, PageView, SimMethod } from '../sim/bridge.ts'

/** The built-in sim plugin is listed by the server, set up on its platform, and on for the project */
export function simRowVisible(server: { plugins?: readonly PluginPresence[] } | null | undefined, settings: { plugins?: ProjectPluginSettings }): boolean {
  const listed = server?.plugins?.find((p) => p.id === 'sim' && p.type === undefined && p.sha256 === undefined)
  if (!listed || listed.available === false) return false
  return pluginEnabled(settings.plugins, { id: 'sim', defaultEnabled: listed.defaultEnabled, ...(listed.required === true ? { required: true as const } : {}) })
}

export function simRequest(method: SimMethod, projectId: string, worktreeId: string): { method: string; params: Record<string, unknown>; timeoutMs: number | undefined } {
  const at = { projectId, worktreeId }
  switch (method) {
    case 'status': return { method: 'sim.status', params: {}, timeoutMs: undefined }
    case 'worktreeDevice': return { method: 'sim.worktreeDevice', params: at, timeoutMs: undefined }
    case 'boot': return { method: 'sim.boot', params: at, timeoutMs: BOOT_TIMEOUT_MS }
    case 'shutdown': return { method: 'sim.shutdown', params: at, timeoutMs: SHUTDOWN_TIMEOUT_MS }
  }
}

export function headerButton(view: PageView | null): { action: 'boot' | 'shutdown'; label: string; disabled: boolean } | null {
  if (!view) return null
  const action = view.kind === 'shutdown' ? 'boot' : view.headerAction
  if (!action) return null
  return { action, label: action === 'boot' ? 'Boot' : 'Shut down', disabled: view.busy }
}

/**
 * What the page hears of an event on the app's connection, as the desktop column does: sim.device and
 * sim.agentTouch (a device is the machine's: they carry no projectId) as they are; sim.owned for this project as a
 * `recheck` (a worktree's own device was made, deleted, forgotten or dropped). Anything else is not the page's.
 */
export function simEventMessage(event: string, payload: unknown, projectId: string): AppMessage | null {
  if (event === 'sim.device') {
    const p = payload as { udid?: unknown; state?: unknown } | null
    return p && typeof p.udid === 'string' && typeof p.state === 'string' ? { type: 'device', event: { udid: p.udid, state: p.state } } : null
  }
  if (event === 'sim.agentTouch') return { type: 'agentTouch', event: payload }
  if (event === 'sim.owned') {
    const named = payload && typeof payload === 'object' ? (payload as { projectId?: unknown }).projectId : undefined
    return named === projectId ? { type: 'action', action: 'recheck' } : null
  }
  return null
}

/**
 * The project device (Settings → Simulator) of the repository that holds the worktree, as the desktop column reads
 * it (devices.ts projectDeviceOf); null when none is set or the worktree isn't in the project.
 */
export function worktreeProjectDevice(repositories: readonly Pick<Repository, 'pluginSettings' | 'worktrees'>[], worktreeId: string): string | null {
  const repo = repositories.find((r) => r.worktrees.some((w) => w.id === worktreeId))
  return repo ? projectDeviceOf(repo.pluginSettings?.sim ?? {}) : null
}

/**
 * Whether the app is still there for the stream: only 'background' is leaving. 'inactive' (Control Center, a
 * call's banner, the app switcher on its way) keeps the page and its stream, as does a state not known yet.
 */
export function appStillThere(state: string | null | undefined): boolean {
  return state !== 'background'
}
