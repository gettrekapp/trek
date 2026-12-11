// The window's server's installed plugins' states (installable feature plugins 0b): plugins.status,
// asked again when the server's list changes (a plugins.list moves the welcome), on plugins.changed
// and on a reconnect; retry through plugins.retry.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getBackend, subscribeBackend } from '../backend'
import { welcomeKey } from './PluginHost'
import type { InstalledServerState } from './pluginsTab'

const STATES = new Set<string>(['running', 'failed', 'clientOnly', 'theme'])
const NONE: Readonly<Record<string, InstalledServerState>> = Object.freeze({})

function parseStatus(answer: unknown): Record<string, InstalledServerState> {
  const list = (answer as { plugins?: unknown } | null)?.plugins
  const next: Record<string, InstalledServerState> = {}
  for (const s of Array.isArray(list) ? (list as unknown[]) : []) {
    if (!s || typeof s !== 'object') continue
    const { id, state, reason, linked } = s as Record<string, unknown>
    if (typeof id !== 'string' || typeof state !== 'string' || !STATES.has(state)) continue
    next[id] = {
      state: state as InstalledServerState['state'],
      ...(typeof reason === 'string' ? { reason } : {}),
      linked: linked === true
    }
  }
  return next
}

export function useInstalledStatus(): {
  states: Readonly<Record<string, InstalledServerState>>
  retry(id: string): Promise<void>
} {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  // The welcome's list: a plugins.list replaces it (ServerProjectWindow), so a change of it asks again.
  const welcome = useSyncExternalStore(subscribeBackend, welcomeKey)
  const [states, setStates] = useState<Readonly<Record<string, InstalledServerState>>>(NONE)
  // The newest request's number: an older answer never overwrites a newer one.
  const seq = useRef(0)
  const refresh = useCallback(() => {
    if (!backend.plugins.projectId) return
    const mine = ++seq.current
    backend.plugins.request('plugins.status', {}).then(
      (answer) => {
        if (getBackend() === backend && mine === seq.current) setStates(parseStatus(answer))
      },
      // A server without plugins.status (or a dropped link): no states, rows show what they know.
      () => {
        if (getBackend() === backend && mine === seq.current) setStates(NONE)
      }
    )
  }, [backend])
  useEffect(() => {
    // Subscribed once the welcome is in: onEvent and onConnected listen on the connection registered then.
    if (!welcome) return
    refresh()
    const offs = [backend.plugins.onEvent('plugins.changed', refresh), backend.plugins.onConnected(refresh)]
    return () => offs.forEach((off) => off())
  }, [backend, welcome, refresh])
  const retry = useCallback(
    async (id: string) => {
      // A plugins.changed after the retry asks again too; the sequence makes the duplicate harmless.
      try {
        await backend.plugins.request('plugins.retry', { id })
      } finally {
        refresh()
      }
    },
    [backend, refresh]
  )
  return { states, retry }
}
