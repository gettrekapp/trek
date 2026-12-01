// The Simulator screen's WebView page ⇄ the app (iOS Simulator S5). The app calls window.__trek(message) with an
// AppMessage; the page posts a PageMessage as JSON (ReactNativeWebView.postMessage). Both sides check what they get:
// the page only ever asks for the four sim methods a viewer needs, and the app sends them on its own connection.
// Each `start` carries the mount's `session` (a nonce): the page puts it on its requests and the app on its replies,
// so a reply meant for an earlier page (whose ids also began at 1) never settles a request on this one.
// Pure, so node --test covers it (scripts/simMobile.test.mjs).

import { streamUrl } from '../../../../src/shared/plugins/streamPath.ts'

export const SIM_METHODS = ['status', 'worktreeDevice', 'boot', 'shutdown'] as const
export type SimMethod = (typeof SIM_METHODS)[number]

/** `refresh`: check again from the start; `recheck`: the worktree's device may have changed (sim.owned) */
export type SimAction = 'boot' | 'shutdown' | 'retry' | 'refresh' | 'recheck'
const ACTIONS: readonly string[] = ['boot', 'shutdown', 'retry', 'refresh', 'recheck']

export interface BridgeError { message: string; code?: string; reason?: string }

export type AppMessage =
  /** Begins (or begins again) watching: the page opens /sim/stream to `url` with `token` in the hello */
  | { type: 'start'; session: string; url: string; token: string; projectId: string; worktreeId: string; clientVersion: string }
  | { type: 'reply'; session: string; id: number; ok: true; result: unknown }
  | { type: 'reply'; session: string; id: number; ok: false; error: BridgeError }
  /** The `sim.device` event */
  | { type: 'device'; event: { udid: string; state: string } }
  /** The `sim.agentTouch` event, unchecked (the page's parseAgentTouch checks it) */
  | { type: 'agentTouch'; event: unknown }
  /** Header buttons; `refresh`: the app's connection came back or the project's device changed; `recheck`: sim.owned */
  | { type: 'action'; action: SimAction }

/** The header's part of the page's view, as the app shows it */
export interface PageView {
  /** The controller's state kind (controller.ts SimViewKind['kind']) */
  kind: string
  status: string
  headerAction: 'boot' | 'shutdown' | null
  busy: boolean
  deviceName: string | null
  own: boolean
  /** An agent touched the device in the last AGENT_BADGE_MS (plugins/sim/client/markers.ts): the header says "Agent" */
  agent: boolean
}

export type PageMessage =
  | { type: 'ready' }
  | { type: 'request'; session: string; id: number; method: SimMethod }
  | { type: 'state'; view: PageView }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0
const str = (v: unknown): v is string => typeof v === 'string'

export function parseAppMessage(raw: unknown): AppMessage | null {
  if (!isObject(raw)) return null
  switch (raw.type) {
    case 'start': {
      const { session, url, token, projectId, worktreeId, clientVersion } = raw
      if (!str(session) || !str(url) || !str(token) || !str(projectId) || !str(worktreeId) || !str(clientVersion)) return null
      return { type: 'start', session, url, token, projectId, worktreeId, clientVersion }
    }
    case 'reply': {
      const session = raw.session
      if (!isId(raw.id) || !str(session)) return null
      if (raw.ok === true) return { type: 'reply', session, id: raw.id, ok: true, result: raw.result }
      const e = raw.error
      if (raw.ok !== false || !isObject(e) || !str(e.message)) return null
      const error: BridgeError = { message: e.message }
      if (str(e.code)) error.code = e.code
      if (str(e.reason)) error.reason = e.reason
      return { type: 'reply', session, id: raw.id, ok: false, error }
    }
    case 'device': {
      const e = raw.event
      if (!isObject(e) || !str(e.udid) || !str(e.state)) return null
      return { type: 'device', event: { udid: e.udid, state: e.state } }
    }
    case 'agentTouch':
      return { type: 'agentTouch', event: raw.event }
    case 'action':
      return str(raw.action) && ACTIONS.includes(raw.action) ? { type: 'action', action: raw.action as SimAction } : null
    default:
      return null
  }
}

function parseView(v: unknown): PageView | null {
  if (!isObject(v) || !str(v.kind) || !str(v.status) || typeof v.busy !== 'boolean' || typeof v.own !== 'boolean' || typeof v.agent !== 'boolean') return null
  if (v.headerAction !== null && v.headerAction !== 'boot' && v.headerAction !== 'shutdown') return null
  if (v.deviceName !== null && !str(v.deviceName)) return null
  return { kind: v.kind, status: v.status, headerAction: v.headerAction, busy: v.busy, deviceName: v.deviceName, own: v.own, agent: v.agent }
}

/** A page's postMessage text */
export function parsePageMessage(text: string): PageMessage | null {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return null }
  if (!isObject(raw)) return null
  switch (raw.type) {
    case 'ready':
      return { type: 'ready' }
    case 'request':
      return isId(raw.id) && str(raw.session) && str(raw.method) && (SIM_METHODS as readonly string[]).includes(raw.method)
        ? { type: 'request', session: raw.session, id: raw.id, method: raw.method as SimMethod }
        : null
    case 'state': {
      const view = parseView(raw.view)
      return view ? { type: 'state', view } : null
    }
    default:
      return null
  }
}

/**
 * The page's narrowed Content-Security-Policy, set at `start` (the built page allows any ws: or wss:): connections
 * only to the server's own origin (the stream URL's scheme, host and port), so the token-bearing socket can go nowhere
 * else. An entry URL that makes no stream URL allows no connection at all.
 */
export function startPolicy(entryUrl: string): string {
  try {
    // streamUrl gives `ws(s)://host[:port]/`: the origin is that without its slash
    return `connect-src ${streamUrl(entryUrl, '/', '').slice(0, -1)}`
  } catch {
    return "connect-src 'none'"
  }
}
