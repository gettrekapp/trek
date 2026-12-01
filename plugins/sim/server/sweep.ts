// The start-up sweep (iOS Simulator S3): an own simulator is kept while its project has the worktree row it was made
// for (its worktree id, whatever its branch now), or its repository has a row on its branch, or any detached row (a
// rebase, bisect or `checkout <sha>` in progress). A row that is still there but missing (its folder gone, a volume
// unmounted) counts: removing the row through Trek offers the delete. Otherwise (the rows dropped outside a Trek
// remove) it is deleted; one whose device no longer exists is dropped. A project not found may be one whose file
// failed to load this time: the record is marked, and only deleted at a later start that still can't find the project
// 24 h after the mark (a start that finds it clears the mark). Only devices in the registry are ever deleted, never a
// project device (deleteOwn), and where the plugin is off for the project they are only forgotten. The helper
// unavailable: nothing changes (the next start tries again).
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Devices } from './devices.ts'
import type { Owned } from './owned.ts'

/** How long a record's project must stay missing (across starts) before the sweep deletes its device */
export const GONE_GRACE_MS = 24 * 3_600_000

export async function sweepOrphans(deps: {
  host: Pick<ServerPluginHost, 'worktrees' | 'isEnabled'>
  owned: Owned
  devices: Pick<Devices, 'withKey' | 'deleteOwn' | 'forget'>
  listed: () => Promise<readonly { udid: string }[]>
  log: (message: string) => void
  now?: () => number
}): Promise<void> {
  const now = deps.now ?? Date.now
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
      let rows: ReturnType<typeof deps.host.worktrees> | null
      try {
        rows = deps.host.worktrees(rec.projectId)
      } catch (err) {
        if ((err as { code?: string }).code !== 'NOT_FOUND') {
          // Anything else: keep it, the next start looks again.
          deps.log(`[sim] orphan sweep: couldn't check ${rec.name}: ${err instanceof Error ? err.message : String(err)}`)
          return
        }
        if (rec.goneSince === undefined) {
          deps.owned.markGone(rec.udid, now())
          deps.log(`[sim] orphan sweep: ${rec.name}'s project isn't loaded; kept, and deleted only if it is still missing at a start a day from now`)
          return
        }
        if (now() - rec.goneSince < GONE_GRACE_MS) return
        rows = null
      }
      // The project is there (again): any earlier mark goes.
      if (rows) deps.owned.clearGone(rec.udid)
      const alive = !!rows && rows.some((w) =>
        (rec.worktreeId !== undefined && w.id === rec.worktreeId) || (w.repoId === rec.repoId && (w.branch === rec.branch || w.branch === null)))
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
