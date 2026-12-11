// The example feature plugin's server half: the handler `example-feature.greet` and the MCP tool
// `example_feature_echo`, both reading the project's greeting; `example-feature.setSecret` stores
// the plugin's secret, which greet reports as set or not (never its value).
import { defineServerPlugin } from '@gettrek/plugin-sdk/server'
import { manifest } from '../manifest.ts'

export const DEFAULT_GREETING = 'Hello from the example feature'

export default defineServerPlugin({
  manifest,
  setup(host) {
    const secret = host.secret('example-feature')
    const greeting = (projectId: string | undefined): string => {
      const value = projectId ? host.projectSettings(projectId).exampleFeatureGreeting : undefined
      return typeof value === 'string' && value ? value : DEFAULT_GREETING
    }
    return {
      // Called as `example-feature.<name>` (host.request('<name>') from the client half)
      handlers: {
        greet: (_params, ctx) => ({ greeting: greeting(ctx.projectId), secretSet: secret.get() !== null }),
        setSecret: (params) => {
          const value = typeof params.value === 'string' && params.value ? params.value : null
          secret.set(value)
          return { secretSet: value !== null }
        }
      },
      // Listed to agents only in the projects where the plugin is on; a name no other tool has
      mcpTools: [
        {
          definition: {
            name: 'example_feature_echo',
            description: "Echoes text back with the project's greeting (the example feature plugin).",
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
          },
          call: (args, ctx) => ({ echo: String(args.text ?? ''), greeting: greeting(ctx.projectId) })
        }
      ]
    }
  }
})
