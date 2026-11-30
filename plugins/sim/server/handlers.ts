// The `sim.*` methods (iOS Simulator S1a). The project device is set through core's repo.setPluginSettings.
import type { PluginHandler } from '../../../src/shared/plugins/server.ts'
import type { Helper } from './helper.ts'
import { viaHelper, type Devices } from './devices.ts'

export function simHandlers(helper: Helper, devices: Devices): Record<string, PluginHandler> {
  return {
    status: async () => {
      const s = await helper.ready()
      return {
        available: s.ok,
        ...(s.problem ? { problem: s.problem } : {}),
        ...(s.xcodeVersion ? { xcodeVersion: s.xcodeVersion } : {}),
        ...(s.helperVersion ? { helperVersion: s.helperVersion } : {})
      }
    },
    devices: async () => ({ devices: await devices.list() }),
    worktreeDevice: async (p) => {
      try {
        const d = await devices.forWorktree(p.projectId, p.worktreeId)
        return { udid: d.udid, device: d }
      } catch (err) {
        if ((err as { details?: { reason?: string } }).details?.reason === 'no-device') return { udid: null, device: null }
        throw err
      }
    },
    boot: async (p) => {
      const d = await devices.forWorktree(p.projectId, p.worktreeId)
      await viaHelper(() => helper.request('boot', { udid: d.udid }))
      return {}
    },
    shutdown: async (p) => {
      const d = await devices.forWorktree(p.projectId, p.worktreeId)
      await viaHelper(() => helper.request('shutdown', { udid: d.udid }))
      return {}
    }
  }
}
