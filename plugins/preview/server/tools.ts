// The preview plugin's MCP tools (hosted previews P2): filled in by Task 9.
import type { PluginMcpTool, ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { PreviewService } from './service.ts'

export const PREVIEW_INSTRUCTIONS = ''
export function previewTools(_deps: { host: Pick<ServerPluginHost, 'session' | 'worktrees'>; svc: PreviewService }): PluginMcpTool[] {
  return []
}
