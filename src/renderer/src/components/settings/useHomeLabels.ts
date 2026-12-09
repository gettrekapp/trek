// Server labels (L): home's labels. From the project topic while it has workers (live); otherwise read
// once with server.labels, and again after this window's own edit (`refresh`).
import { useCallback, useEffect, useState } from 'react'
import { useAppStore } from '../../store'
import { getBackend } from '../../backend'
import type { ServerLabels } from '../../../../shared/serverLabels.ts'

export function useHomeLabels(): { labels: ServerLabels | undefined; refresh: (next?: ServerLabels) => void } {
  const published = useAppStore((s) => s.project?.homeLabels)
  const [fetched, setFetched] = useState<ServerLabels | undefined>(undefined)
  const refresh = useCallback((next?: ServerLabels) => {
    if (next) setFetched(next)
    else getBackend().servers.labels().then(setFetched, () => {})
  }, [])
  useEffect(() => {
    if (!published) refresh()
  }, [published, refresh])
  return { labels: published ?? fetched, refresh }
}
