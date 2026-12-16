// The preview plugin's server half (hosted previews P2): a worktree's branch deployed to Trek Cloud.
import { defineServerPlugin, type PluginInstance, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { PREVIEW_MANIFEST } from '../manifest.ts'
import { previewHandlers } from './handlers.ts'
import { previewLifecycle } from './lifecycle.ts'
import { PreviewService } from './service.ts'
import { PREVIEW_INSTRUCTIONS, previewTools } from './tools.ts'

export function setupPreview(host: ServerPluginHost, options: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {}): PluginInstance {
  const svc = new PreviewService(host)
  return {
    handlers: previewHandlers(host, svc),
    worktreeLifecycle: previewLifecycle(svc),
    mcpTools: previewTools({ host, svc, ...(options.sleep ? { sleep: options.sleep } : {}) }),
    mcpInstructions: PREVIEW_INSTRUCTIONS
  }
}

export const previewServerPlugin = defineServerPlugin({ manifest: PREVIEW_MANIFEST, setup: (host) => setupPreview(host) })
