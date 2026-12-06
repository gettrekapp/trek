// The ticket providers an any-ticket trigger may pick (W7c), from the project's plugins on the server, each with whether it can
// search. Asked when the trigger's inspector shows, and again on a plugin change (a key set or cleared, an install), a reconnect,
// and a change of the project's plugin switches (the server sends no plugins.changed for those). Null while the first answer is
// out; `{ failed }` when the ask failed (offline, refused). A server without workflowExtras answers `unsupported` without being
// asked (backendV2). Before the window's first welcome its capabilities are unknown: it waits instead of asking, so a premature
// "update it" never shows, and asks again when workflowExtras or the welcome changes. On a reconnect the previous capabilities
// stand until the new welcome; ask() re-reads them live on connect.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { getBackend, subscribeBackend } from '../backend'
import { useAppStore } from '../store'
import { useFeatures } from '../useFeatures'
import { statusesAsk, type TicketSearchProvidersView } from '../workflows'

export function useTicketSearchProviders(): TicketSearchProvidersView {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const projectId = backend.plugins.projectId
  const extras = useFeatures().workflowExtras
  // useFeatures re-renders this when the welcome's capabilities arrive, so reading the welcome here is current
  const welcomed = backend.plugins.welcome() !== undefined
  // The switches as text: a project update that hands a new object with the same switches doesn't re-ask
  const plugins = useAppStore((s) => JSON.stringify(s.project?.plugins ?? null))
  const [view, setView] = useState<TicketSearchProvidersView>(null)
  useEffect(() => {
    if (!projectId || statusesAsk(extras, welcomed) === 'wait') {
      setView(null)
      return
    }
    let current = true
    // Only the newest ask's answer counts: an older one that settles later doesn't overwrite it
    let seq = 0
    const ask = (): void => {
      const mine = ++seq
      // Re-read live: a connect can come before the first welcome, and then this waits for it (the welcome re-runs the effect)
      if (statusesAsk(backend.features.workflowExtras, backend.plugins.welcome() !== undefined) === 'wait') {
        setView(null)
        return
      }
      backend.workflows.ticketSearchProviders().then(
        (answer) => {
          if (current && mine === seq) setView(answer)
        },
        (err: unknown) => {
          if (current && mine === seq) setView({ failed: err instanceof Error ? err.message : String(err) })
        }
      )
    }
    ask()
    const offPlugins = backend.plugins.onEvent('plugins.changed', ask)
    const offConnected = backend.plugins.onConnected(ask)
    return () => {
      current = false
      offPlugins()
      offConnected()
    }
  }, [backend, projectId, plugins, extras, welcomed])
  return view
}
