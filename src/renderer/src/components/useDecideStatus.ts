// What can answer the window's project's Decide steps now: Jev (a TypeSafe key set, the plugin on) and
// the agents with a decide hook. Asked when the editor opens, and again on a plugin change (a key set
// or cleared, an install), a reconnect, a new agent list, and a change of the project's plugin
// switches, the project's or the server's default agent (the server sends no plugins.changed for those). Null before the answer,
// after a failed ask, and from a server without `workflowDecide`.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { DecideAvailability } from '../../../shared/workflows/validate'
import { getBackend, subscribeBackend } from '../backend'
import { useAppStore } from '../store'
import { useFeatures } from '../useFeatures'

export function useDecideStatus(): DecideAvailability | null {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const on = useFeatures().workflowDecide
  const projectId = backend.plugins.projectId
  const agents = useAppStore((s) => s.serverAgents)
  const serverDefault = useAppStore((s) => s.serverAgents?.llmDefault)
  // A project update may hand new objects for these even when they didn't change: only a real change re-asks
  const plugins = useSameValue(useAppStore((s) => s.project?.plugins))
  const projectDefault = useSameValue(useAppStore((s) => s.project?.llmDefault))
  const [status, setStatus] = useState<DecideAvailability | null>(null)
  useEffect(() => {
    if (!on || !projectId) {
      setStatus(null)
      return
    }
    let current = true
    // Only the newest ask's answer counts: an older one that settles later doesn't overwrite it
    let seq = 0
    const check = (): void => {
      const mine = ++seq
      backend.workflows.decideStatus().then(
        (s) => {
          if (current && mine === seq) setStatus(s)
        },
        () => {
          // offline or refused: unknown, so the inspector says it is checking rather than guess
          if (current && mine === seq) setStatus(null)
        }
      )
    }
    check()
    const offPlugins = backend.plugins.onEvent('plugins.changed', check)
    const offConnected = backend.plugins.onConnected(check)
    return () => {
      current = false
      offPlugins()
      offConnected()
    }
  }, [backend, on, projectId, agents, serverDefault, plugins, projectDefault])
  return status
}

/** `value`, or the last one while it has the same content (compared only when the reference changes) */
function useSameValue<T>(value: T): T {
  const last = useRef(value)
  if (last.current !== value && JSON.stringify(last.current) !== JSON.stringify(value)) last.current = value
  return last.current
}
