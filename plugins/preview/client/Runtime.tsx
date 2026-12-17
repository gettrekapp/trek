// The preview plugin's Runtime (hosted previews P3): one per window and project. It reads the account
// and this project's records now, on host.onChanged, when the repositories change and every TICK_MS,
// and asks each recorded branch's status when it's due (poll.dueStatuses). Nothing reaches the cloud
// for a branch without a record.
import { useEffect } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { previewApi } from './api.ts'
import { accountChanged } from './model.ts'
import { dueStatuses, refreshRecords, refreshStatus } from './poll.ts'
import { usePreviewStore } from './store.ts'

const TICK_MS = 15_000

export function PreviewRuntime(): null {
  const host = usePluginHost()
  useEffect(() => {
    usePreviewStore.getState().reset()
    let cancelled = false
    let running = false
    /** A tick asked for while one ran: one more runs when it ends */
    let again = false
    // The refreshes write to the store only while this Runtime is mounted (and the window current)
    const live = { ...host, isCurrent: () => !cancelled && host.isCurrent() }
    const tick = async (): Promise<void> => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        const account = await previewApi(host).account().catch(() => null)
        if (!live.isCurrent()) return
        if (account) {
          const store = usePreviewStore.getState()
          // Saved or removed: the statuses held were answered for the old account
          if (accountChanged(store.account, account)) store.forgetStatuses()
          store.setAccount(account)
        }
        await refreshRecords(live)
        if (!live.isCurrent()) return
        const { records, statuses, busy } = usePreviewStore.getState()
        await Promise.all(dueStatuses(records, statuses, busy, host.repos()).map(([repoId, branch]) => refreshStatus(live, repoId, branch)))
      } finally {
        running = false
        if (again && !cancelled) {
          again = false
          void tick()
        }
      }
    }
    void tick()
    const off = host.onChanged(() => void tick())
    const offRepos = host.onReposChanged(() => void tick())
    const interval = setInterval(() => void tick(), TICK_MS)
    return () => {
      cancelled = true
      clearInterval(interval)
      off()
      offRepos()
      usePreviewStore.getState().reset()
    }
  }, [host])
  return null
}
