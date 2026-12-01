// The start-up sweep (iOS Simulator S3): an own simulator whose project is gone, or whose repository has no worktree
// row on its branch, is deleted; one whose device no longer exists is dropped. A row that is still there but missing
// (its folder gone, a volume unmounted) keeps its device: removing the row through Trek offers the delete. So what
// is swept is rows dropped outside a Trek remove (a worktree removed by git and its row dropped, a project removed) and
// a worktree switched to another branch (its old branch's device). Only devices in the registry are ever deleted,
// never a project device (deleteOwn), and where the plugin is off for the project they are only forgotten. The helper
// unavailable: nothing changes (the next start tries again).
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Devices } from './devices.ts'
import type { Owned } from './owned.ts'

export async function sweepOrphans(deps: {
  host: Pick<ServerPluginHost, 'worktrees' | 'isEnabled'>
  owned: Owned
  devices: Pick<Devices, 'withKey' | 'deleteOwn' | 'forget'>
  listed: () => Promise<readonly { udid: string }[]>
  log: (message: string) => void
}): Promise<void> {
  if (deps.owned.all().length === 0) return
  let listed: readonly { udid: string }[]
  try {
    listed = await deps.listed()
  } catch (err) {
    deps.log(`[sim] orphan sweep skipped: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  for (const first of [...deps.owned.all()]) {
    await deps.devices.withKey(first.projectId, first.repoId, first.branch, async () => {
      // Again under the key: a teardown or setOwn may have changed it meanwhile.
      const rec = deps.owned.byUdid(first.udid)
      if (!rec) return
      let alive: boolean
      try {
        alive = deps.host.worktrees(rec.projectId).some((w) => w.repoId === rec.repoId && w.branch === rec.branch)
      } catch (err) {
        // NOT_FOUND: the project is gone. Anything else: keep it, the next start looks again.
        if ((err as { code?: string }).code !== 'NOT_FOUND') {
          deps.log(`[sim] orphan sweep: couldn't check ${rec.name}: ${err instanceof Error ? err.message : String(err)}`)
          return
        }
        alive = false
      }
      if (alive) return
      if (!listed.some((d) => d.udid === rec.udid)) {
        deps.devices.forget(rec.udid)
        deps.log(`[sim] orphan sweep: ${rec.name} (${rec.udid}) no longer exists; record dropped`)
        return
      }
      if (!deps.host.isEnabled(rec.projectId)) {
        deps.devices.forget(rec.udid)
        deps.log(`[sim] orphan sweep: the iOS Simulator plugin is off for its project; Trek forgets ${rec.name} (${rec.udid}), which stays on the Mac`)
        return
      }
      try {
        await deps.devices.deleteOwn(rec)
        deps.log(`[sim] orphan sweep: deleted ${rec.name} (${rec.udid}): its worktree is gone`)
      } catch (err) {
        deps.log(`[sim] orphan sweep: couldn't delete ${rec.name} (${rec.udid}): ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  }
}
