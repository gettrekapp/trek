// The page's SimApi (iOS Simulator S5): the WebView page has no connection to the server's main socket, so each
// sim.* request goes to the app as a `request` message and settles on its `reply` (the app sends it on its own
// connection). A reply that never comes fails TIMEOUT a little after the server's own wait; close() fails what is
// in flight NOT_CONNECTED. Errors keep `code` and `details.reason`, as controller.ts reads them. Pure.
import { BOOT_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, type SimApi } from '../../../../plugins/sim/client/api.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../../../../src/shared/client/connection.ts'
import type { AppMessage, SimMethod } from './bridge.ts'

/** Past the app's own timeout for the request, before the page gives up on a reply */
export const REQUEST_GRACE_MS = 5_000
/** status and worktreeDevice go with no timeout of their own: the app's connection's default */
const DEFAULT_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS
const TIMEOUTS: Record<SimMethod, number> = { status: DEFAULT_TIMEOUT_MS, worktreeDevice: DEFAULT_TIMEOUT_MS, boot: BOOT_TIMEOUT_MS, shutdown: SHUTDOWN_TIMEOUT_MS }

export interface BridgeApiDeps {
  post(message: { type: 'request'; id: number; method: SimMethod }): void
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export type BridgeApi = Pick<SimApi, 'status' | 'worktreeDevice' | 'boot' | 'shutdown' | 'setOwn'> & {
  /** A `reply` from the app */
  reply(message: Extract<AppMessage, { type: 'reply' }>): void
  close(): void
}

type Coded = Error & { code: string; details?: { reason: string } }
const coded = (message: string, code: string, reason?: string): Coded =>
  Object.assign(new Error(message), { code }, reason ? { details: { reason } } : {})

export function createBridgeApi(deps: BridgeApiDeps): BridgeApi {
  let nextId = 0
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: unknown }>()
  const call = (method: SimMethod): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = deps.setTimeout(() => {
        pending.delete(id)
        reject(coded(`No answer to ${method} from the app`, 'TIMEOUT'))
      }, TIMEOUTS[method] + REQUEST_GRACE_MS)
      pending.set(id, { resolve, reject, timer })
      deps.post({ type: 'request', id, method })
    })
  return {
    status: () => call('status'),
    // The app knows the worktree: the method alone is enough
    worktreeDevice: () => call('worktreeDevice'),
    boot: () => call('boot'),
    shutdown: () => call('shutdown'),
    setOwn: () => Promise.reject(coded('Own simulators are set from the desktop, not the phone', 'BAD_REQUEST')),
    reply(message) {
      const p = pending.get(message.id)
      if (!p) return
      pending.delete(message.id)
      deps.clearTimeout(p.timer)
      if (message.ok) p.resolve(message.result)
      else p.reject(coded(message.error.message, message.error.code ?? 'FAILED', message.error.reason))
    },
    close() {
      for (const [id, p] of pending) {
        pending.delete(id)
        deps.clearTimeout(p.timer)
        p.reject(coded('The Simulator screen closed', 'NOT_CONNECTED'))
      }
    }
  }
}
