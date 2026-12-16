// The preview plugin's part in a worktree's teardown (hosted previews P2): removing a worktree whose
// branch has a preview environment offers "Delete the preview environment …", ticked. A promote or a
// move keeps the branch, and with it the environment: nothing to offer. Cheap where nothing was made:
// the plan reads only the records file.
import type { PluginCallContext, WorktreeLifecycle } from '../../../src/shared/plugins/server.ts'
import type { PreviewService } from './service.ts'

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function previewLifecycle(svc: Pick<PreviewService, 'recordOf' | 'deleteFor'>): WorktreeLifecycle {
  const projectOf = (ctx: PluginCallContext): string => ctx.projectId ?? ''
  return {
    plan: async (ctx, worktree, op) => {
      if (op !== 'remove') return []
      const record = svc.recordOf(projectOf(ctx), worktree)
      return record ? [{ id: 'delete', label: `Delete the preview environment ${hostOf(record.url)}`, checked: true }] : []
    },
    teardown: async (ctx, worktree, op, ids) => {
      if (op !== 'remove' || !ids.includes('delete')) return
      await svc.deleteFor(projectOf(ctx), worktree)
    }
  }
}
