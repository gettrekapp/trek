// The phone's Simulator screen (iOS Simulator S5), the pure part: whether the worktree screen shows the Simulator
// row, how a page request goes on the wire (the desktop column's methods, params and timeouts: plugins/sim/client/
// api.ts), and the header's one button. node --test covers it (scripts/simMobile.test.mjs).
import { pluginEnabled, type PluginPresence, type ProjectPluginSettings } from '../shared.ts'
import { BOOT_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS } from '../../../../plugins/sim/client/api.ts'
import type { PageView, SimMethod } from '../sim/bridge.ts'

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
