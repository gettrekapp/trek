// The example feature plugin's server half: the handler `example-feature.greet` and the MCP tool
// `example_feature_echo`, both reading the project's greeting; `setSecret` and `clearSecret` store
// and remove the plugin's secret, which greet reports as set or not (never its value).
import { defineServerPlugin, pluginError } from '@gettrek/plugin-sdk/server'
import { manifest } from '../manifest.ts'

export const DEFAULT_GREETING = 'Hello from the example feature'
const MAX_SECRET = 4096

export default defineServerPlugin({
  manifest,
  setup(host) {
    const secret = () => host.secret('example-feature')
    const greeting = (projectId: string | undefined): string => {
      const value = projectId ? host.projectSettings(projectId).exampleFeatureGreeting : undefined
      return typeof value === 'string' && value ? value : DEFAULT_GREETING
    }
    const secretSet = (): boolean | null => {
      try {
        return secret().get() !== null
      } catch {
        return null // unreadable (the secrets file): unknown, not a failed greet
      }
    }
    return {
      // Called as `example-feature.<name>` (host.request('<name>', params) from the client half).
      handlers: {
        greet: (_params, ctx) => ({ greeting: greeting(ctx.projectId), secretSet: secretSet() }),
        setSecret: (params) => {
          // A thrown pluginError reaches the client with its code; anything else as TOOL_ERROR.
          if (typeof params.value !== 'string') throw pluginError('BAD_REQUEST', 'value must be a string')
          const value = params.value.trim()
          if (!value) throw pluginError('BAD_REQUEST', 'value is required')
          if (value.length > MAX_SECRET) throw pluginError('BAD_REQUEST', `value must be at most ${MAX_SECRET} characters`)
          secret().set(value)
          host.changed() // every window re-reads (host.onChanged)
          return { secretSet: true }
        },
        clearSecret: () => {
          secret().set(null)
          host.changed()
          return { secretSet: false }
        }
      },
      // Listed to agents only in the projects where the plugin is on; a name no other tool has.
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
