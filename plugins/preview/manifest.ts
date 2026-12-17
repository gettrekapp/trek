// The preview plugin (hosted preview environments P2): deploys a worktree's docker compose to Trek
// Cloud and gives it a public URL. Built in, off by default. The server half sends a snapshot of the
// worktree to the trek-cloud service; the client half (P3) shows the chip, panel and settings.
import type { PluginManifest } from '../../src/shared/plugins/manifest.ts'

export const PREVIEW_MANIFEST: PluginManifest = {
  id: 'preview',
  version: '1.0.0',
  name: 'Preview environments',
  description: "Deploy a worktree's docker compose to Trek Cloud and get a public URL for it.",
  defaultEnabled: false,
  secrets: ['preview'],
  repoSettings: { composeFiles: 'string', service: 'string', port: 'number', size: 'string', env: 'text' },
  branchSettings: { env: 'text' }
}
