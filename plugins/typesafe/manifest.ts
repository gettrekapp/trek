// The TypeSafe plugin (Workflows W2a): Jev, TypeSafe's decision model, answers workflow Decide steps
// with the server's TypeSafe API key.
import type { PluginManifest } from '../../src/shared/plugins/manifest.ts'

export const TYPESAFE_MANIFEST: PluginManifest = {
  id: 'typesafe',
  version: '1.0.0',
  name: 'TypeSafe',
  description: "Jev, TypeSafe's decision model, answers workflow Decide steps with the server's TypeSafe API key. Without a key, Decide steps set to Auto ask an agent instead.",
  defaultEnabled: true,
  secrets: ['typesafe']
}
