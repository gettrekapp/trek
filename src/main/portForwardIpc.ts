// ipcMain wiring for the port forwarder (portForward.ts), the way v2streamIpc.ts wires the stream relay: the core is
// Electron-free and tested; this file only connects it to windows and to the app server list.
import { ipcMain, type WebContents } from 'electron'
import { getAppServer, getAppServerToken } from './appServers'
import { createPortForwarder, type PortForwarderDeps } from './portForward.ts'
import type { PortForwardEvent, PortForwardRequest } from '../shared/types'

/** More ports than a stack block plus a compose file publish is not a real request */
const MAX_REQUEST_PORTS = 64
const MAX_ID_LENGTH = 256

const watched = new WeakSet<WebContents>()
const forwarder = createPortForwarder<WebContents>({
  // Cast: its send() types want an ArrayBuffer-backed view; TCP chunks never sit on a SharedArrayBuffer.
  WebSocket: WebSocket as unknown as PortForwarderDeps<WebContents>['WebSocket'],
  // Wrapped: appServers.ts imports this module (closePortsForServer), so read its exports at call time.
  entries: { get: (id) => getAppServer(id), token: (id) => getAppServerToken(id) },
  send: (owner, event: PortForwardEvent) => {
    if (!owner.isDestroyed()) owner.send('portForward:event', event)
  }
})

/** A window's ports close when its page goes (closed, reloaded, crashed). */
function watch(owner: WebContents): void {
  if (watched.has(owner)) return
  watched.add(owner)
  owner.once('destroyed', () => forwarder.ownerGone(owner))
  owner.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) forwarder.ownerGone(owner)
  })
  owner.on('render-process-gone', () => forwarder.ownerGone(owner))
}

/** An app server entry removed or re-pointed: its forwarded ports close. */
export function closePortsForServer(serverEntryId: string): void {
  forwarder.closeForServer(serverEntryId)
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH

/** The renderer's request, checked field by field (anything else is dropped) */
export function parsePortForwardRequest(req: unknown): PortForwardRequest {
  const r = (req && typeof req === 'object' ? req : {}) as Record<string, unknown>
  const { serverEntryId, projectId, worktreeId, ports } = r
  if (!isId(serverEntryId) || !isId(projectId) || !isId(worktreeId)) throw new Error('bad port forward request')
  if (!Array.isArray(ports) || ports.length > MAX_REQUEST_PORTS) throw new Error('bad port forward request')
  if (!ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535)) throw new Error('bad port forward request')
  return { serverEntryId, projectId, worktreeId, ports: [...ports] as number[] }
}

export function registerPortForward(): void {
  ipcMain.handle('portForward:forward', (event, req: unknown): Promise<PortForwardEvent> => {
    const parsed = parsePortForwardRequest(req)
    watch(event.sender)
    return forwarder.forward(event.sender, parsed)
  })
  ipcMain.on('portForward:stop', (event, key: unknown) => {
    if (typeof key === 'string' && key.length <= MAX_ID_LENGTH * 3 + 2) forwarder.stop(event.sender, key)
  })
}
