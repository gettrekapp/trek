// Remote stack port forwarding in a panel (spec 2026-12-16): forward a worktree's ports through main, follow its
// events, and stop when the panel says the stack stopped, the window goes offline, the worktree changes or the
// panel unmounts. Only in the desktop app's window on a remote server, never for a worker's row. Each panel has
// its own scope ('stack', 'docker'), so one panel's Stop leaves the other's ports alone.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { WEB_ENTRY_ID, isLocalEntryId } from '../../shared/appServerRules.ts'
import { getBackend } from './backend'
import { createForwardController } from './portForwardController.ts'
import { disconnectedStates, type PortStates } from './portForwardStates.ts'
import { useAppStore } from './store'
import { useFeatures } from './useFeatures'

export { isForwarding, mergePortStates, type PortStates } from './portForwardStates.ts'

export interface PortForward {
  /** Forwarding can be offered here at all; when false the panels look and act as before */
  available: boolean
  states: PortStates
  forwarding: boolean
  /** A forward request is in flight (the buttons wait) */
  pending: boolean
  /** Main holds a forward for this panel (Stop shows), even when no port forwards */
  holding: boolean
  /** The last forward request's failure (no answer from main), else null */
  error: string | null
  /** The window's server's name, for "Forwarding … → <name>" */
  serverName: string
  /** Forward these ports; resolves to the ports' states (empty when it could not ask) */
  forward(ports: number[]): Promise<PortStates>
  stop(): void
}

/** Whether this window can forward a row's ports: the desktop app on a remote server with `portForward`, not a worker's row */
export function usePortForwardAvailable(onWorker: boolean): boolean {
  const serverWindow = useAppStore((s) => s.serverWindow)
  const feature = useFeatures().portForward
  return (
    !!serverWindow &&
    !isLocalEntryId(serverWindow.serverEntryId) &&
    // The web client can't listen on this computer's ports (its portForward refuses)
    serverWindow.serverEntryId !== WEB_ENTRY_ID &&
    feature &&
    !onWorker
  )
}

export function usePortForward(
  worktreeId: string,
  opts: { onWorker: boolean; active: boolean; scope: 'stack' | 'docker' }
): PortForward {
  const serverWindow = useAppStore((s) => s.serverWindow)
  const offline = useAppStore((s) => s.serverOffline)
  const available = usePortForwardAvailable(opts.onWorker)
  const [ctl] = useState(() => createForwardController(window.api.portForward))
  const snap = useSyncExternalStore(ctl.subscribe, ctl.snapshot)

  useEffect(() => ctl.attach(), [ctl])

  const { scope } = opts
  const forward = useCallback(
    async (ports: number[]): Promise<PortStates> => {
      if (!serverWindow || !available || ports.length === 0) return {}
      const { serverEntryId, projectId } = serverWindow
      return ctl.forward({ serverEntryId, projectId, worktreeId, ports, scope })
    },
    [ctl, serverWindow, available, worktreeId, scope]
  )
  const stop = useCallback(() => ctl.stop(), [ctl])

  // Stack stopped: stop. Window offline: stop, and say so on the ports that were forwarding.
  useEffect(() => {
    if (!opts.active) ctl.stop()
  }, [opts.active, ctl])
  useEffect(() => {
    if (offline) ctl.stop(disconnectedStates)
  }, [offline, ctl])
  // Worktree changed or panel gone
  useEffect(() => () => ctl.stop(), [worktreeId, ctl])

  const serverName = getBackend().plugins.welcome()?.serverName || 'the server'
  return { available, ...snap, serverName, forward, stop }
}
