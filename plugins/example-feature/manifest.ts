// The example feature plugin's manifest (installable feature plugins 0c): the one source for its
// package's manifest.json and for the plugin both halves export. Not built into Trek: installed on
// a server like any other feature plugin.
import type { PluginManifest } from '@gettrek/plugin-sdk/server'

export const manifest: PluginManifest = {
  id: 'example-feature',
  version: '1.0.0',
  name: 'Example feature',
  description: 'The reference feature plugin: a worktree chip, a server handler, an MCP tool, a secret and a project setting.',
  // Ignored for an installed plugin (it starts off in every project); the type asks for it.
  defaultEnabled: false,
  type: 'feature',
  contract: 1,
  secrets: ['example-feature'],
  projectSettings: { exampleFeatureGreeting: 'string' }
}
