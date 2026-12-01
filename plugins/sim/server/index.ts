// The iOS Simulator plugin's server side (iOS Simulator S1a): trek-sim, the sim.* methods, /sim/stream.
import { dirname } from 'node:path'
import { defineServerPlugin, type PluginInstance, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SIM_MANIFEST } from '../manifest.ts'
import { createDevices } from './devices.ts'
import { simHandlers } from './handlers.ts'
import { createHelper, unavailableHelper } from './helper.ts'
import { createOwned } from './owned.ts'
import { createStreams } from './streams.ts'
import { resolveHelperCommand } from './helperPath.ts'

/**
 * Tests run the fake helper (`node fakeTrekSim.mjs`) and script it through `spawnEnv`; `machine` stands in for
 * process.platform and process.arch.
 */
export interface SimOptions {
  helperCommand?: string
  helperArgs?: string[]
  spawnEnv?: Record<string, string>
  machine?: { platform: string; arch: string }
  /** Stands in for /sim/stream's viewer count per device (the boot limit's "nobody is watching") */
  viewers?: (udid: string) => number
}

export const NEEDS_APPLE_SILICON = 'The iOS Simulator needs an Apple silicon Mac (Xcode 27 runs only on Apple silicon)'

/** Why trek-sim can't run on this machine before trying it: an Intel Mac (trek-sim ships arm64 only) */
export function machineProblem(machine: { platform: string; arch: string }): string | undefined {
  return machine.platform === 'darwin' && machine.arch !== 'arm64' ? NEEDS_APPLE_SILICON : undefined
}

export function setupSim(host: ServerPluginHost, options: SimOptions = {}): PluginInstance {
  const cwd = dirname(host.dataFile('devices.json'))
  const problem = machineProblem(options.machine ?? { platform: process.platform, arch: process.arch })
  const helper = problem ? unavailableHelper(problem) : createHelper({
    command: options.helperCommand ?? resolveHelperCommand(host),
    ...(options.helperArgs ? { args: options.helperArgs } : {}),
    cwd,
    spawn: (command, args, spawnOptions) =>
      host.spawn(command, args, options.spawnEnv ? { ...spawnOptions, env: { ...spawnOptions.env, ...options.spawnEnv } } : spawnOptions),
    log: host.log
  })
  const owned = createOwned({ file: host.dataFile('devices.json'), log: (m) => host.log.warn(m) })
  const devices = createDevices(host, helper, owned)
  const streams = createStreams(host, helper, devices)
  devices.setViewers(options.viewers ?? streams.viewers)
  return {
    handlers: simHandlers(helper, devices),
    streams: { stream: streams.accept },
    dispose: () => {
      streams.closeAll()
      helper.stop()
    }
  }
}

export const simServerPlugin = defineServerPlugin({ manifest: SIM_MANIFEST, setup: (host) => setupSim(host) })
