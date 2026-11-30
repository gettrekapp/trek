// plugins/sim/server/index.ts (grows in Tasks 8-10)
import { defineServerPlugin, type PluginInstance, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SIM_MANIFEST } from '../manifest.ts'

export function setupSim(_host: ServerPluginHost): PluginInstance {
  return { handlers: {} }
}

export const simServerPlugin = defineServerPlugin({ manifest: SIM_MANIFEST, setup: (host) => setupSim(host) })
