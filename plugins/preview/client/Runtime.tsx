// The preview plugin's Runtime (hosted previews P3): one per window and project. It reads the account
// and this project's records now, on host.onChanged, when the repositories change and every TICK_MS,
// and asks each recorded branch's status when it's due (poll.dueStatuses). Nothing reaches the cloud
// for a branch without a record.
import { useEffect } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { previewApi } from './api.ts'
import { dueStatuses, refreshRecords, refreshStatus } from './poll.ts'
import { usePreviewStore } from './store.ts'

const TICK_MS = 15_000

export function PreviewRuntime(): null {
  const host = usePluginHost()
  useEffect(() => {
    usePreviewStore.getState().reset()
    let cancelled = false
    let running = false
    const tick = async (): Promise<void> => {
      if (running) return
      running = true
      try {
        const account = await previewApi(host).account().catch(() => null)
        if (cancelled || !host.isCurrent()) return
        if (account) usePreviewStore.getState().setAccount(account)
        await refreshRecords(host)
        if (cancelled) return
        const { records, statuses, busy } = usePreviewStore.getState()
        await Promise.all(dueStatuses(records, statuses, busy, host.repos()).map(([repoId, branch]) => refreshStatus(host, repoId, branch)))
      } finally {
        running = false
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
