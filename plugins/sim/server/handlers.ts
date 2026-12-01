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
    worktreeDevice: async (p) => ({ ...(await devices.describe(p.projectId, p.worktreeId)) }),
    setOwn: async (p) => ({ ...(await devices.setOwn(p.projectId, p.worktreeId, p.own)) }),
    bootLimit: async () => ({ limit: devices.bootLimit() }),
    setBootLimit: async (p) => ({ limit: devices.setBootLimit(p.limit) }),
    boot: async (p) => {
      const { device: d } = await devices.forWorktree(p.projectId, p.worktreeId)
      const settled = await devices.ensureRoom(d.udid)
      try {
        await viaHelper(() => helper.request('boot', { udid: d.udid }))
      } finally {
        settled()
      }
      return {}
    },
    shutdown: async (p) => {
      const { device: d } = await devices.forWorktree(p.projectId, p.worktreeId)
      await viaHelper(() => helper.request('shutdown', { udid: d.udid }))
      return {}
    }
  }
}
