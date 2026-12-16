// ipcMain wiring for the port forwarder (portForward.ts), the way v2streamIpc.ts wires the stream relay: the core is
// Electron-free and tested; this file only connects it to windows and to the app server list.
import { ipcMain, type WebContents } from 'electron'
import { getAppServer, getAppServerToken } from './appServers'
import { createPortForwarder, type PortForwarderDeps } from './portForward.ts'
import { MAX_KEY_LENGTH, parsePortForwardRequest } from './portForwardRules.ts'
import type { PortForwardEvent } from '../shared/types'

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

export function registerPortForward(): void {
  ipcMain.handle('portForward:forward', (event, req: unknown): Promise<PortForwardEvent> => {
    const parsed = parsePortForwardRequest(req)
    watch(event.sender)
    return forwarder.forward(event.sender, parsed)
  })
  ipcMain.on('portForward:stop', (event, key: unknown) => {
    if (typeof key === 'string' && key.length <= MAX_KEY_LENGTH) forwarder.stop(event.sender, key)
  })
}
