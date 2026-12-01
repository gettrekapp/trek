// The `sim.*` methods (iOS Simulator S1a). The project device is set through core's repo.setPluginSettings.
import type { PluginHandler } from '../../../src/shared/plugins/server.ts'
import type { Helper } from './helper.ts'
import { viaHelper, type Devices } from './devices.ts'

/** Boots `udid` through the boot limit (an own device may shut others down first); the column's Boot and sim_boot (S4) */
export async function bootDevice(helper: Pick<Helper, 'request'>, devices: Pick<Devices, 'ensureRoom'>, udid: string): Promise<void> {
  const settled = await devices.ensureRoom(udid)
  try {
    await viaHelper(() => helper.request('boot', { udid }))
  } finally {
    settled()
  }
}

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
      await bootDevice(helper, devices, d.udid)
      return {}
    },
    shutdown: async (p) => {
      const { device: d } = await devices.forWorktree(p.projectId, p.worktreeId)
      await viaHelper(() => helper.request('shutdown', { udid: d.udid }))
      return {}
    }
  }
}
