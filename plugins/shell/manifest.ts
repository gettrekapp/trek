// Shell terminals: plain interactive shells on the Trek server, as tabs beside a worktree's agent sessions and
// in the Global panel. No agent can see or reach them (they are no session's).
import type { PluginManifest } from '../../src/shared/plugins/manifest.ts'

export const SHELL_MANIFEST: PluginManifest = {
  id: 'shell',
  version: '1.0.0',
  name: 'Terminals',
  description: "Plain shell terminals on the server, in a worktree's folder or the Global panel. Agents can't see or use them.",
  defaultEnabled: false,
  // The shell to run instead of the server user's default ($SHELL; PowerShell on Windows)
  projectSettings: { shellPath: 'string' }
}
