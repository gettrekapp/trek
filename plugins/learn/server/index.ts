// The Learn plugin's server half: the knowledge and suggestion stores, Learn passes in both modes, learn.* handlers
// and MCP tools.
import { join, dirname } from 'node:path'
import { defineServerPlugin, type ServerPluginHost, type PluginInstance } from '../../../src/shared/plugins/server.ts'
import { LEARN_MANIFEST } from '../manifest.ts'
import { createKnowledgeStore } from './store.ts'
import { createSuggestionStore } from './suggestionStore.ts'
import { createPasses } from './passes.ts'
import { learnHandlers } from './handlers.ts'
import { learnTools, LEARN_MCP_INSTRUCTIONS } from './tools.ts'
import { suggestTools } from './suggestTools.ts'
import { learningPrompt } from './prompt.ts'
import { suggestionPrompt } from './suggestionPrompt.ts'

export function setupLearn(host: ServerPluginHost): PluginInstance {
  const file = host.dataFile('knowledge.json')
  const warn = (m: string): void => host.log.warn(m)
  const store = createKnowledgeStore({ file, warn })
  const suggestions = createSuggestionStore({ file: host.dataFile('suggestions.json'), warn })
  const passes = createPasses({
    host,
    digestDir: join(dirname(file), 'digests'),
    modes: {
      learn: {
        name: 'Learn From',
        title: (branch) => `Learn: ${branch}`,
        isRead: (projectId, sessionId) => store.isLearned(projectId, sessionId),
        markRead: (projectId, sessionIds) => store.markLearned(projectId, sessionIds),
        prompt: (_projectId, input) => learningPrompt(input)
      },
      suggest: {
        name: 'Suggest improvements',
        title: (branch) => `Suggest: ${branch}`,
        isRead: (projectId, sessionId) => suggestions.isSuggested(projectId, sessionId),
        markRead: (projectId, sessionIds) => suggestions.markSuggested(projectId, sessionIds),
        prompt: (projectId, input) =>
          suggestionPrompt({ ...input, flow: host.projectFlow(projectId), previous: suggestions.list(projectId).map(({ title, target, status }) => ({ title, target, status })) })
      }
    }
  })
  return {
    handlers: learnHandlers({ host, store, suggestions, passes }),
    mcpTools: [...learnTools({ host, store, passes }), ...suggestTools({ host, suggestions, passes })],
    mcpInstructions: LEARN_MCP_INSTRUCTIONS,
    dispose: () => passes.dispose()
  }
}

export const learnServerPlugin = defineServerPlugin({ manifest: LEARN_MANIFEST, setup: setupLearn })
