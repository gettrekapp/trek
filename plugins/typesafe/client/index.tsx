// The TypeSafe plugin's client half (W2a): its Settings section, the API key Jev's Decide steps use.
// Whether Decide steps can use Jev reaches the canvas through `workflow.decideStatus`, not this plugin.
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { TYPESAFE_MANIFEST } from '../manifest.ts'
import { TypeSafeSettings } from './TypeSafeSettings.tsx'

export const typesafeClientPlugin = defineClientPlugin({
  manifest: TYPESAFE_MANIFEST,
  slots: { settings: TypeSafeSettings }
})
