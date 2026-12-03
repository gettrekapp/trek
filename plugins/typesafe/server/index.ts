// The TypeSafe plugin's server half (Workflows W2a): the server's TypeSafe key (`typesafe.status`,
// `typesafe.setKey`, `typesafe.clearKey`; write-only, never sent back) and Jev as the decision
// provider for workflow Decide steps. Setting a key asks TypeSafe nothing: a bad key shows when a
// Decide step runs ("TypeSafe rejected the key").
import { defineServerPlugin, requireApiKey, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { DecisionProvider } from '../../../src/shared/plugins/decisions.ts'
import { TYPESAFE_MANIFEST } from '../manifest.ts'
import { createJevClient, type JevClientOptions } from './jev.ts'

export function setupTypeSafe(host: ServerPluginHost, options: Pick<JevClientOptions, 'fetch' | 'sleep' | 'timeoutMs'> = {}) {
  const key = host.secret('typesafe')
  const jev = createJevClient({ key, endpoint: host.testEndpoint('TREK_TYPESAFE_URL'), ...options })
  const decisionProvider: DecisionProvider = {
    id: TYPESAFE_MANIFEST.id,
    available: () => jev.hasKey(),
    ask: (req, signal) => jev.ask(req, signal)
  }
  return {
    handlers: {
      status: () => ({ hasKey: jev.hasKey() }),
      setKey: (p: Record<string, unknown>) => {
        key.set(requireApiKey(p.apiKey))
        host.changed()
        return { ok: true }
      },
      clearKey: () => {
        key.set(null)
        host.changed()
        return null
      }
    },
    decisionProvider
  }
}

export const typesafeServerPlugin = defineServerPlugin({
  manifest: TYPESAFE_MANIFEST,
  setup: (host) => setupTypeSafe(host)
})
