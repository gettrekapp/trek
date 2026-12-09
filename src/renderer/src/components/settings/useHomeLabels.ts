// Server labels (L): home's labels. From the project topic while it has workers (live); otherwise read
// with server.labels, and kept live by the server's `server.labelsChanged` event (another window's
// edit, a re-detect) and this window's own edit (`refresh`). Nothing without feature `serverLabels`.
import { useCallback, useEffect, useState } from 'react'
import { useAppStore } from '../../store'
import { getBackend } from '../../backend'
import { useFeatures } from '../../useFeatures'
import type { ServerLabels } from '../../../../shared/serverLabels.ts'

export function useHomeLabels(): { labels: ServerLabels | undefined; refresh: (next?: ServerLabels) => void } {
  const enabled = useFeatures().serverLabels
  const published = useAppStore((s) => s.project?.homeLabels)
  const [fetched, setFetched] = useState<ServerLabels | undefined>(undefined)
  const refresh = useCallback(
    (next?: ServerLabels) => {
      if (next) setFetched(next)
      else if (enabled) getBackend().servers.labels().then(setFetched, () => {})
    },
    [enabled]
  )
  useEffect(() => {
    if (enabled && !published) refresh()
  }, [enabled, published, refresh])
  useEffect(() => {
    if (!enabled) return
    const backend = getBackend()
    const offEvent = backend.plugins.onEvent('server.labelsChanged', (payload) => {
      const labels = (payload as { labels?: ServerLabels } | null)?.labels
      if (labels) setFetched(labels)
    })
    // A change while the link was down sent no event: read again once it is back.
    const offConnected = backend.plugins.onConnected(() => {
      if (!useAppStore.getState().project?.homeLabels) refresh()
    })
    return () => {
      offEvent()
      offConnected()
    }
  }, [enabled, refresh])
  return { labels: enabled ? (published ?? fetched) : undefined, refresh }
}
