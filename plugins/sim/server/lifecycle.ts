// A worktree's own simulator in its teardown (iOS Simulator S3): `sim:destroy` before a remove or move (not a promote:
// the branch, and so its device, carries on). Ticked: deleted. Unticked: core runs no teardown, so the worktree.removed
// activity tells Trek to forget it, and the device stays on the Mac as an ordinary one. A failed delete never blocks
// the remove: it is logged and the record kept, so the start-up sweep retries.
import type { ActivityEvent } from '../../../src/shared/plugins/activity.ts'
import type { PluginCallContext, PluginWorktree, ServerPluginHost, WorktreeLifecycle } from '../../../src/shared/plugins/server.ts'
import type { Devices } from './devices.ts'
import type { Owned } from './owned.ts'

export const destroyLabel = (name: string): string => `Delete this worktree's simulator “${name}”`

export interface LifecycleDeps {
  host: Pick<ServerPluginHost, 'worktrees'>
  owned: Owned
  devices: Pick<Devices, 'withKey' | 'deleteOwn' | 'forget'>
  log: (message: string) => void
  emit: (projectId: string, worktreeId: string) => void
}

export function simLifecycle(deps: LifecycleDeps): WorktreeLifecycle & { removed(event: ActivityEvent): Promise<void> } {
  const { owned, devices } = deps
  /** Records whose ticked delete failed: kept for the sweep, never forgotten by the remove that follows */
  const retry = new Set<string>()
  const recordOf = (ctx: PluginCallContext, wt: PluginWorktree) =>
    ctx.projectId && wt.branch ? owned.find(ctx.projectId, wt.repoId, wt.branch) : undefined
  return {
    // Cheap: the registry only, no helper call.
    plan: async (ctx, wt, op) => {
      const rec = op === 'promote' ? undefined : recordOf(ctx, wt)
      // Each remove dialog (and runTeardown, before a teardown) plans again: an old failed delete's mark goes, so it
      // can't keep a later unticked remove from forgetting the device.
      if (rec) retry.delete(rec.udid)
      return rec ? [{ id: 'destroy', label: destroyLabel(rec.name), checked: true }] : []
    },
    teardown: async (ctx, wt, op, ids) => {
      const projectId = ctx.projectId
      if (op === 'promote' || !ids.includes('destroy') || !projectId || !wt.branch) return
      const branch = wt.branch
      await devices.withKey(projectId, wt.repoId, branch, async () => {
        const rec = owned.find(projectId, wt.repoId, branch)
        if (!rec) return
        try {
          await devices.deleteOwn(rec)
          retry.delete(rec.udid)
        } catch (err) {
          retry.add(rec.udid)
          deps.log(`[sim] couldn't delete ${rec.name} (${rec.udid}): ${err instanceof Error ? err.message : String(err)}; the next start retries`)
          return
        }
        deps.emit(projectId, wt.id)
      })
    },
    /** worktree.removed: a remove with sim:destroy unticked leaves a record; Trek forgets it once no present worktree has the branch */
    async removed(event) {
      if (event.kind !== 'worktree.removed' || !event.branch) return
      const { projectId, repoId, branch, worktreeId } = event
      await devices.withKey(projectId, repoId, branch, async () => {
        const rec = owned.find(projectId, repoId, branch)
        // One-shot: the remove right after a failed ticked delete leaves the record for the sweep; a later one doesn't.
        if (!rec || retry.delete(rec.udid)) return
        let others: boolean
        try {
          others = deps.host.worktrees(projectId).some((w) => w.present && w.repoId === repoId && w.branch === branch)
        } catch {
          return
        }
        if (others) return
        devices.forget(rec.udid)
        deps.log(`[sim] ${branch}'s worktree was removed without deleting its simulator; Trek forgets ${rec.name} (${rec.udid}), which stays on the Mac`)
        deps.emit(projectId, worktreeId)
      })
    }
  }
}
