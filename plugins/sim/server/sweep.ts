// The start-up sweep (iOS Simulator S3): an own simulator whose project is gone, or whose repository has no present
// worktree on its branch, is deleted; one whose device no longer exists is dropped. Only devices in the registry are
// ever deleted, and never a project device (deleteOwn). The helper unavailable: nothing changes (the next start tries
// again). A worktree switched to another branch loses its old branch's own device here.
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Devices } from './devices.ts'
import type { Owned } from './owned.ts'

export async function sweepOrphans(deps: {
  host: Pick<ServerPluginHost, 'worktrees'>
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
        alive = deps.host.worktrees(rec.projectId).some((w) => w.present && w.repoId === rec.repoId && w.branch === rec.branch)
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
      try {
        await deps.devices.deleteOwn(rec)
        deps.log(`[sim] orphan sweep: deleted ${rec.name} (${rec.udid}): its worktree is gone`)
      } catch (err) {
        deps.log(`[sim] orphan sweep: couldn't delete ${rec.name} (${rec.udid}): ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  }
}
