// The preview plugin's part in a worktree's teardown (hosted previews P2): removing a worktree whose
// branch has a preview environment offers "Delete the preview environment …", ticked. A promote or a
// move keeps the branch, and with it the environment: nothing to offer. Cheap where nothing was made:
// the plan reads only the records file. Signed out, the item is offered unticked: the delete can't
// reach the cloud, and the environment stays until the cloud's TTL.
//
// Known gap: removing a whole repository or project doesn't delete its branches' preview environments
// (there is no beforeRepoRemove hook); they stay until the cloud removes them after 7 days unused.
import type { PluginCallContext, WorktreeLifecycle } from '../../../src/shared/plugins/server.ts'
import type { PreviewService } from './service.ts'

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function previewLifecycle(svc: Pick<PreviewService, 'recordOf' | 'deleteFor' | 'account'>): WorktreeLifecycle {
  const projectOf = (ctx: PluginCallContext): string => ctx.projectId ?? ''
  return {
    plan: async (ctx, worktree, op) => {
      if (op !== 'remove') return []
      const record = svc.recordOf(projectOf(ctx), worktree)
      if (!record) return []
      const label = `Delete the preview environment ${hostOf(record.url)}`
      if (!svc.account().configured) return [{ id: 'delete', label: `${label} (signed out: it stays until the cloud removes it after 7 days unused)`, checked: false }]
      return [{ id: 'delete', label, checked: true }]
    },
    teardown: async (ctx, worktree, op, ids) => {
      if (op !== 'remove' || !ids.includes('delete')) return
      await svc.deleteFor(projectOf(ctx), worktree)
    }
  }
}
