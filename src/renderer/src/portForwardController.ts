// One panel's port forward (spec 2026-12-16), without React: at most one forward request in flight (a repeat call
// gets the same answer), Stop cancels one still in flight (its answer is let go once it comes), and the next request
// waits for a cancelled one's answer, so the late stop can't land on the new forward's key. usePortForward wraps it;
// node tests drive it with a fake bridge.
import type { PortForwardApi, PortForwardEvent, PortForwardRequest } from '../../shared/types'
import { isForwarding, mergePortStates, type PortStates } from './portForwardStates.ts'

export interface ForwardSnapshot {
  states: PortStates
  forwarding: boolean
  /** A forward request is in flight */
  pending: boolean
  /** Main answered a forward that hasn't been stopped: Stop has something to let go, even with no port forwarding */
  holding: boolean
  /** The last forward request's failure (main didn't answer with states), else null */
  error: string | null
}

interface Call {
  cancelled: boolean
  promise: Promise<PortStates>
}

export function createForwardController(api: PortForwardApi) {
  let key: string | null = null
  let states: PortStates = {}
  let error: string | null = null
  let pending: Call | null = null
  /** A cancelled call's answer, still coming: the next forward starts after it */
  let settling: Promise<unknown> = Promise.resolve()
  let snap: ForwardSnapshot = { states, forwarding: false, pending: false, holding: false, error }
  const listeners = new Set<() => void>()

  const emit = (): void => {
    snap = { states, forwarding: isForwarding(states), pending: !!pending, holding: key !== null, error }
    for (const l of listeners) l()
  }

  const onEvent = (e: PortForwardEvent): void => {
    if (e.key !== key) return
    states = mergePortStates(states, e.ports)
    emit()
  }

  return {
    snapshot: (): ForwardSnapshot => snap,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Follows main's events for this forward; returns the unsubscribe */
    attach: (): (() => void) => api.onEvent(onEvent),

    /** Forwards the request's ports (all of them again on a retry: main keeps the ones already forwarding) */
    forward(req: PortForwardRequest): Promise<PortStates> {
      if (pending) return pending.promise
      const call = { cancelled: false } as Call
      const after = settling
      call.promise = (async (): Promise<PortStates> => {
        try {
          await after
          if (call.cancelled) return {}
          const res = await api.forward(req)
          if (call.cancelled) {
            // Stopped while main set it up: let it go
            api.stop(res.key)
            return {}
          }
          key = res.key
          states = mergePortStates({}, res.ports)
          return states
        } catch (err) {
          if (!call.cancelled) error = err instanceof Error ? err.message : String(err)
          return {}
        } finally {
          if (pending === call) {
            pending = null
            emit()
          }
        }
      })()
      pending = call
      error = null
      emit()
      return call.promise
    },

    /** Stops the forward (and one in flight). `after`: what the ports show instead of nothing (disconnected) */
    stop(after?: (s: PortStates) => PortStates): void {
      const had = !!pending || !!key || Object.keys(states).length > 0 || !!error
      if (pending) {
        pending.cancelled = true
        settling = pending.promise
        pending = null
      }
      if (key) api.stop(key)
      key = null
      states = after ? after(states) : {}
      error = null
      if (had) emit()
    }
  }
}

export type ForwardController = ReturnType<typeof createForwardController>
