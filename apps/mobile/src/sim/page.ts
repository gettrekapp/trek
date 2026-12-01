// The Simulator screen's WebView page (iOS Simulator S5): the desktop column's controller (plugins/sim/client/
// controller.ts) on a real WebSocket to /sim/stream (the phone's token in the hello), WebCodecs drawing on a canvas
// that fits the page, the column's own message/spinner texts, and agent touch markers. View-only: no input is ever
// sent. sim.* requests and events go through the app (bridge.ts); the header is the app's (it gets `state`). At
// `start` the page narrows its CSP to the server's origin and takes the mount's session: its requests carry it, and a
// reply with another session (meant for an earlier page) is ignored.
// Bundled by scripts/build-terminal.mjs into simHtml.generated.ts (DOM only: no Node built-ins, no Buffer).
import { createSimController, type SimController, type SimViewState } from '../../../../plugins/sim/client/controller.ts'
import { keepsLastFrame, simColumnView } from '../../../../plugins/sim/client/view.ts'
import { AGENT_BADGE_MS, MARKER_MS, markerStyle, parseAgentTouch, pictureRect, swipeStyle } from '../../../../plugins/sim/client/markers.ts'
import { pictureMatches } from '../../../../plugins/sim/client/inputController.ts'
import { openPluginStream } from '../../../../src/renderer/src/plugins/pluginStream.ts'
import { browserStream, type StreamSocketClass } from '../../../../src/web/browserStream.ts'
import { parseAppMessage, startPolicy, type AppMessage, type PageMessage } from './bridge.ts'
import { createBridgeApi, type BridgeApi } from './bridgeApi.ts'
import { pageView } from './pageView.ts'

declare global {
  interface Window {
    __trek?: (message: unknown) => void
    ReactNativeWebView?: { postMessage(text: string): void }
  }
}

const post = (m: PageMessage): void => window.ReactNativeWebView?.postMessage(JSON.stringify(m))
const canvas = document.getElementById('c') as HTMLCanvasElement
const message = document.getElementById('m') as HTMLDivElement
const spinner = document.getElementById('s') as HTMLDivElement
const markers = document.getElementById('k') as HTMLDivElement

/** The parts of a WebCodecs VideoFrame drawn here */
interface Frame { close(): void; displayWidth?: number; displayHeight?: number }

/** As SimColumn.tsx: the canvas takes the frame's size, the frame is drawn over all of it, then closed */
function drawFrame(frame: Frame): void {
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const { displayWidth: w, displayHeight: h } = frame
    if (w && h && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w
      canvas.height = h
    }
    ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, canvas.width, canvas.height)
  } finally {
    frame.close()
  }
}

let controller: SimController | null = null
let api: BridgeApi | null = null
/** The controller's sim.device listeners (fed by the app's `device` messages) */
const deviceListeners = new Set<(e: { udid: string; state: string }) => void>()
let offState: (() => void) | null = null
let hadFrames = false
let lastPosted = ''
/** This page's session (the app's nonce for the mount, from `start`): replies with another are not ours */
let session: string | null = null
/** An agent touched the device lately: the header says "Agent" */
let agent = false
let agentTimer: number | undefined
/** The policy set at the first start (a later one would only narrow it further: CSPs add up) */
let policySet = false

function render(state: SimViewState): void {
  const keep = keepsLastFrame(hadFrames, state)
  // A stream that ended for good leaves no stale picture for the next one to flash
  if (hadFrames && !keep) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
  hadFrames = keep
  const v = simColumnView(state, hadFrames)
  // The column's texts, with the phone's own words where the desktop's don't fit
  const text =
    state.kind === 'unsupported'
      ? "This device can't decode the simulator's video"
      : state.kind === 'noDevice'
        ? "No simulator is set for this project. Choose one in the desktop app's Settings → Simulator."
        : v.message
  message.textContent = text ?? ''
  message.hidden = !text
  spinner.hidden = !v.spinner
  canvas.hidden = v.canvas === 'hidden'
  canvas.classList.toggle('dim', v.canvas === 'dim')
  if (v.canvas !== 'live') markers.replaceChildren()
  const view = pageView(state, hadFrames, agent)
  const key = JSON.stringify(view)
  if (key !== lastPosted) {
    lastPosted = key
    post({ type: 'state', view })
  }
}

function stop(): void {
  offState?.()
  offState = null
  controller?.stop()
  controller = null
  api?.close()
  api = null
  deviceListeners.clear()
  markers.replaceChildren()
  window.clearTimeout(agentTimer)
  agent = false
  session = null
}

/** Connections only to the server's origin, before the token-bearing socket opens */
function narrowPolicy(entryUrl: string): void {
  if (policySet) return
  policySet = true
  const meta = document.createElement('meta')
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = startPolicy(entryUrl)
  document.head.appendChild(meta)
}

function start(m: Extract<AppMessage, { type: 'start' }>): void {
  stop()
  narrowPolicy(m.url)
  session = m.session
  const ours = m.session
  hadFrames = false
  lastPosted = ''
  canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
  const bridge = createBridgeApi({
    post: (r) => post({ ...r, session: ours }),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id as number)
  })
  api = bridge
  // The page's own socket to the server the app is paired with (entry URL → ws(s)://host/sim/stream)
  const transport = browserStream(() => m.url, WebSocket as unknown as StreamSocketClass)
  const c = createSimController({
    worktreeId: m.worktreeId,
    api: bridge,
    openStream: (worktreeId) =>
      openPluginStream({
        transport,
        serverEntryId: '',
        pluginId: 'sim',
        name: 'stream',
        query: { projectId: m.projectId, worktreeId },
        client: 'trek-mobile',
        clientVersion: m.clientVersion,
        token: m.token
      }),
    onDeviceEvent: (listener) => {
      deviceListeners.add(listener)
      return () => deviceListeners.delete(listener)
    },
    onFrame: (frame) => drawFrame(frame as Frame),
    now: () => Date.now(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id as number)
  })
  controller = c
  offState = c.subscribe(() => render(c.getState()))
  render(c.getState())
  void c.start()
}

/** An agent's touch (S4), only over a live picture of this device at the stream's current size */
function showMarker(data: unknown): void {
  const e = parseAgentTouch(data)
  const state = controller?.getState()
  if (!e || !state || state.kind !== 'streaming' || !state.hasFrame || state.device?.udid !== e.udid || canvas.hidden) return
  if (!pictureMatches(canvas, state.format)) return
  const box = canvas.getBoundingClientRect()
  const rect = pictureRect({ width: box.width, height: box.height }, { width: canvas.width, height: canvas.height })
  if (!rect) return
  // The markers layer fills the page, as the canvas does
  const inPage = { ...rect, left: rect.left + box.left, top: rect.top + box.top }
  const el = document.createElement('div')
  if (e.kind === 'swipe') {
    const line = swipeStyle(inPage, e.x, e.y, e.toX ?? e.x, e.toY ?? e.y)
    el.className = 'mk line'
    el.style.cssText = `left:${line.left}px;top:${line.top}px;width:${line.length}px;transform:rotate(${line.angle}deg)`
  } else {
    const at = markerStyle(inPage, e.x, e.y)
    el.className = 'mk tap'
    el.style.cssText = `left:${at.left}px;top:${at.top}px`
  }
  markers.appendChild(el)
  // animationend may never come (no animations): a timer removes it
  window.setTimeout(() => el.remove(), MARKER_MS + 400)
  // As the desktop column: the header says "Agent" for a while after each marker
  window.clearTimeout(agentTimer)
  agent = true
  agentTimer = window.setTimeout(() => {
    agent = false
    if (controller) render(controller.getState())
  }, AGENT_BADGE_MS)
  render(state)
}

window.__trek = (raw: unknown): void => {
  const m = parseAppMessage(raw)
  if (!m) return
  switch (m.type) {
    case 'start':
      start(m)
      return
    case 'reply':
      if (m.session === session) api?.reply(m)
      return
    case 'device':
      for (const l of [...deviceListeners]) l(m.event)
      return
    case 'agentTouch':
      showMarker(m.event)
      return
    case 'action':
      if (!controller) return
      if (m.action === 'boot') void controller.boot()
      else if (m.action === 'shutdown') void controller.shutdown()
      else if (m.action === 'retry') void controller.retry()
      else if (m.action === 'recheck') void controller.recheck()
      else void controller.refresh()
      return
  }
}
window.addEventListener('pagehide', stop)
post({ type: 'ready' })
