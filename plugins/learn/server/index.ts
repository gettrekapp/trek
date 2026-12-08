// The Learn plugin's server half: the knowledge store, Learn passes, learn.* handlers and MCP tools.
import { join, dirname } from 'node:path'
import { defineServerPlugin, type ServerPluginHost, type PluginInstance } from '../../../src/shared/plugins/server.ts'
import { LEARN_MANIFEST } from '../manifest.ts'
import { createKnowledgeStore } from './store.ts'
import { createPasses } from './passes.ts'
import { learnHandlers } from './handlers.ts'
import { learnTools, LEARN_MCP_INSTRUCTIONS } from './tools.ts'

export function setupLearn(host: ServerPluginHost): PluginInstance {
  const file = host.dataFile('knowledge.json')
  const store = createKnowledgeStore({ file, warn: (m) => host.log.warn(m) })
  const passes = createPasses({ host, store, digestDir: join(dirname(file), 'digests') })
  return {
    handlers: learnHandlers({ host, store, passes }),
    mcpTools: learnTools({ host, store, passes }),
    mcpInstructions: LEARN_MCP_INSTRUCTIONS,
    dispose: () => passes.dispose()
  }
}

export const learnServerPlugin = defineServerPlugin({ manifest: LEARN_MANIFEST, setup: setupLearn })
