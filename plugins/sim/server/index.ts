// The iOS Simulator plugin's server side (iOS Simulator S1a): trek-sim, the sim.* methods, /sim/stream.
import { dirname } from 'node:path'
import { defineServerPlugin, type PluginInstance, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SIM_MANIFEST } from '../manifest.ts'
import { createDevices } from './devices.ts'
import { simHandlers } from './handlers.ts'
import { createHelper } from './helper.ts'
import { createStreams } from './streams.ts'
import { resolveHelperCommand } from './helperPath.ts'

/** Tests run the fake helper (`node fakeTrekSim.mjs`) and script it through `spawnEnv` */
export interface SimOptions { helperCommand?: string; helperArgs?: string[]; spawnEnv?: Record<string, string> }

export function setupSim(host: ServerPluginHost, options: SimOptions = {}): PluginInstance {
  const cwd = dirname(host.dataFile('devices.json'))
  const helper = createHelper({
    command: options.helperCommand ?? resolveHelperCommand(host),
    ...(options.helperArgs ? { args: options.helperArgs } : {}),
    cwd,
    spawn: (command, args, spawnOptions) =>
      host.spawn(command, args, options.spawnEnv ? { ...spawnOptions, env: { ...spawnOptions.env, ...options.spawnEnv } } : spawnOptions),
    log: host.log
  })
  const devices = createDevices(host, helper)
  const streams = createStreams(host, helper, devices)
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
