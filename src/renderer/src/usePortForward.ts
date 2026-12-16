// Remote stack port forwarding in a panel (spec 2026-12-16): forward a worktree's ports through main, follow its
// events, and stop when the panel says the stack stopped, the window goes offline, the worktree changes or the
// panel unmounts. Only in the desktop app's window on a remote server, never for a worker's row.
import { useCallback, useEffect, useRef, useState } from 'react'
import { WEB_ENTRY_ID, isLocalEntryId } from '../../shared/appServerRules.ts'
import { getBackend } from './backend'
import { disconnectedStates, isForwarding, mergePortStates, type PortStates } from './portForwardStates.ts'
import { useAppStore } from './store'
import { useFeatures } from './useFeatures'

export { isForwarding, mergePortStates, type PortStates } from './portForwardStates.ts'

export interface PortForward {
  /** Forwarding can be offered here at all; when false the panels look and act as before */
  available: boolean
  states: PortStates
  forwarding: boolean
  /** The last forward request's failure (no answer from main), else null */
  error: string | null
  /** The window's server's name, for "Forwarding … → <name>" */
  serverName: string
  /** Forward these ports; resolves to the ports' states (empty when it could not ask) */
  forward(ports: number[]): Promise<PortStates>
  stop(): void
}

export function usePortForward(worktreeId: string, opts: { onWorker: boolean; active: boolean }): PortForward {
  const serverWindow = useAppStore((s) => s.serverWindow)
  const offline = useAppStore((s) => s.serverOffline)
  const feature = useFeatures().portForward
  const available =
    !!serverWindow &&
    !isLocalEntryId(serverWindow.serverEntryId) &&
    // The web client can't listen on this computer's ports (its portForward refuses)
    serverWindow.serverEntryId !== WEB_ENTRY_ID &&
    feature &&
    !opts.onWorker
  const [states, setStates] = useState<PortStates>({})
  const [error, setError] = useState<string | null>(null)
  const keyRef = useRef<string | null>(null)
  // Bumped by every stop: a forward that answers after one is let go at once
  const generation = useRef(0)

  useEffect(
    () =>
      window.api.portForward.onEvent((e) => {
        if (e.key === keyRef.current) setStates((s) => mergePortStates(s, e.ports))
      }),
    []
  )

  const release = useCallback((after?: (s: PortStates) => PortStates) => {
    generation.current++
    const key = keyRef.current
    if (!key) return
    window.api.portForward.stop(key)
    keyRef.current = null
    setStates((s) => (after ? after(s) : {}))
  }, [])

  const stop = useCallback(() => {
    release()
    setError(null)
  }, [release])

  const forward = useCallback(
    async (ports: number[]): Promise<PortStates> => {
      if (!serverWindow || !available || ports.length === 0) return {}
      const asked = ++generation.current
      setError(null)
      try {
        const res = await window.api.portForward.forward({
          serverEntryId: serverWindow.serverEntryId,
          projectId: serverWindow.projectId,
          worktreeId,
          ports
        })
        if (generation.current !== asked) {
          // Stopped (or asked again) while main set it up: let this one go
          window.api.portForward.stop(res.key)
          return {}
        }
        keyRef.current = res.key
        const next = mergePortStates({}, res.ports)
        setStates(next)
        return next
      } catch (err) {
        if (generation.current === asked) setError(err instanceof Error ? err.message : String(err))
        return {}
      }
    },
    [serverWindow, available, worktreeId]
  )

  // Stack stopped: stop. Window offline: stop, and say so on the ports that were forwarding.
  useEffect(() => {
    if (!opts.active) release()
  }, [opts.active, release])
  useEffect(() => {
    if (offline) release(disconnectedStates)
  }, [offline, release])
  // Worktree changed or panel gone
  useEffect(() => () => release(), [worktreeId, release])

  const serverName = getBackend().plugins.welcome()?.serverName || 'the server'
  return {
    available,
    states,
    forwarding: isForwarding(states),
    error,
    serverName,
    forward,
    stop
  }
}
