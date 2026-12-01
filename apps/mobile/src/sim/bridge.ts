// The Simulator screen's WebView page ⇄ the app (iOS Simulator S5). The app calls window.__trek(message) with an
// AppMessage; the page posts a PageMessage as JSON (ReactNativeWebView.postMessage). Both sides check what they get:
// the page only ever asks for the four sim methods a viewer needs, and the app sends them on its own connection.
// Pure, so node --test covers it (scripts/simMobile.test.mjs).

export const SIM_METHODS = ['status', 'worktreeDevice', 'boot', 'shutdown'] as const
export type SimMethod = (typeof SIM_METHODS)[number]

export type SimAction = 'boot' | 'shutdown' | 'retry' | 'refresh'
const ACTIONS: readonly string[] = ['boot', 'shutdown', 'retry', 'refresh']

export interface BridgeError { message: string; code?: string; reason?: string }

export type AppMessage =
  /** Begins (or begins again) watching: the page opens /sim/stream to `url` with `token` in the hello */
  | { type: 'start'; url: string; token: string; projectId: string; worktreeId: string; clientVersion: string }
  | { type: 'reply'; id: number; ok: true; result: unknown }
  | { type: 'reply'; id: number; ok: false; error: BridgeError }
  /** The `sim.device` event */
  | { type: 'device'; event: { udid: string; state: string } }
  /** The `sim.agentTouch` event, unchecked (the page's parseAgentTouch checks it) */
  | { type: 'agentTouch'; event: unknown }
  /** Header buttons; `refresh`: the app's connection came back */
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
}

export type PageMessage =
  | { type: 'ready' }
  | { type: 'request'; id: number; method: SimMethod }
  | { type: 'state'; view: PageView }
  | { type: 'log'; message: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0
const str = (v: unknown): v is string => typeof v === 'string'

export function parseAppMessage(raw: unknown): AppMessage | null {
  if (!isObject(raw)) return null
  switch (raw.type) {
    case 'start': {
      const { url, token, projectId, worktreeId, clientVersion } = raw
      if (!str(url) || !str(token) || !str(projectId) || !str(worktreeId) || !str(clientVersion)) return null
      return { type: 'start', url, token, projectId, worktreeId, clientVersion }
    }
    case 'reply': {
      if (!isId(raw.id)) return null
      if (raw.ok === true) return { type: 'reply', id: raw.id, ok: true, result: raw.result }
      const e = raw.error
      if (raw.ok !== false || !isObject(e) || !str(e.message)) return null
      const error: BridgeError = { message: e.message }
      if (str(e.code)) error.code = e.code
      if (str(e.reason)) error.reason = e.reason
      return { type: 'reply', id: raw.id, ok: false, error }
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
  if (!isObject(v) || !str(v.kind) || !str(v.status) || typeof v.busy !== 'boolean' || typeof v.own !== 'boolean') return null
  if (v.headerAction !== null && v.headerAction !== 'boot' && v.headerAction !== 'shutdown') return null
  if (v.deviceName !== null && !str(v.deviceName)) return null
  return { kind: v.kind, status: v.status, headerAction: v.headerAction, busy: v.busy, deviceName: v.deviceName, own: v.own }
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
      return isId(raw.id) && str(raw.method) && (SIM_METHODS as readonly string[]).includes(raw.method)
        ? { type: 'request', id: raw.id, method: raw.method as SimMethod }
        : null
    case 'state': {
      const view = parseView(raw.view)
      return view ? { type: 'state', view } : null
    }
    case 'log':
      return str(raw.message) ? { type: 'log', message: raw.message } : null
    default:
      return null
  }
}
