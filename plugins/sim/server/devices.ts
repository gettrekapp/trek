// The simulators the helper knows (iOS Simulator S1a): the list, the last state of each, and which one a worktree uses.
import { pluginError, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Helper } from './helper.ts'

export interface SimDevice { udid: string; name: string; state: string; runtime: string; deviceType: string }

export function createDevices(host: ServerPluginHost, helper: Helper) {
  const states = new Map<string, string>()
  helper.onEvent((e) => {
    if (e.event !== 'deviceState' || typeof e.udid !== 'string' || typeof e.state !== 'string') return
    states.set(e.udid, e.state)
    host.emitAll('device', { udid: e.udid, state: e.state })
  })
  helper.onRestart(() => states.clear())
  const list = async (): Promise<SimDevice[]> => {
    const { devices } = await viaHelper(() => helper.request('list', {}))
    if (!Array.isArray(devices)) throw pluginError('TOOL_ERROR', 'trek-sim sent a bad device list', { reason: 'failed' })
    for (const d of devices as SimDevice[]) states.set(d.udid, d.state)
    return devices
  }
  return {
    list,
    /** The device a worktree uses (S1: its repository's project device), checked against the helper's list */
    async forWorktree(projectId: unknown, worktreeId: unknown): Promise<SimDevice> {
      const wt = await host.checkedWorktree(projectId, worktreeId)
      // Core doesn't gate plugin methods by project: the switch is checked here, before any helper call.
      if (!host.isEnabled(projectId as string)) throw pluginError('TOOL_ERROR', 'The iOS Simulator plugin is off for this project', { reason: 'off' })
      const udid = host.repoSettings(projectId as string, wt.repoId).projectDevice
      if (typeof udid !== 'string' || udid === '') throw pluginError('NOT_FOUND', 'No simulator is chosen for this repository', { reason: 'no-device' })
      const device = (await list()).find((d) => d.udid === udid)
      if (!device) throw pluginError('NOT_FOUND', 'The chosen simulator no longer exists', { reason: 'no-device' })
      return device
    },
    /** The last state seen (kept for S1b and tests) */
    state: (udid: string): string | undefined => states.get(udid)
  }
}

/** A helper call with its errors as plugin errors */
export async function viaHelper<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    const code = (err as { code?: string }).code
    const message = err instanceof Error ? err.message : String(err)
    if (code === 'UNAVAILABLE') throw pluginError('TOOL_ERROR', message, { reason: 'unavailable' })
    if (code === 'NOT_FOUND') throw pluginError('NOT_FOUND', message, { reason: 'no-device' })
    if (code === 'BAD_STATE') throw pluginError('CONFLICT', message, { reason: 'bad-state' })
    throw pluginError('TOOL_ERROR', message, { reason: code === 'TIMEOUT' ? 'timeout' : 'failed' })
  }
}

export type Devices = ReturnType<typeof createDevices>
