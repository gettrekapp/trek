// The iOS Simulator plugin (iOS Simulator S1a): our Swift helper trek-sim drives the server Mac's simulators; a
// device's screen streams to clients over /sim/stream. macOS with Xcode 27+ only.
import type { PluginManifest } from '../../src/shared/plugins/manifest.ts'

export const SIM_MANIFEST: PluginManifest = {
  id: 'sim',
  version: '1.0.0',
  name: 'iOS Simulator',
  description: "See and drive the server Mac's iOS simulators beside a worktree's terminal (macOS, Xcode 27+).",
  defaultEnabled: true,
  platforms: ['darwin'],
  // The repository's simulator (a UDID): every worktree uses it until S3's own devices.
  repoSettings: { projectDevice: 'string' }
}
