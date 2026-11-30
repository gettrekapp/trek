// ipcMain wiring for the plugin stream relay (v2stream.ts): the core is Electron-free and tested; this file only
// connects it to windows and to the app server list, the same way v2relay.ts does for v2 sockets.
import { ipcMain, type WebContents } from 'electron'
import { getAppServer, getAppServerToken, isAppServerRemoving } from './appServers'
import { createStreamRelay } from './v2stream.ts'
import type { StreamRelayEvent, V2StreamOpenResult } from '../shared/types'

const relay = createStreamRelay<WebContents>({
  WebSocket,
  // Wrapped: appServers.ts imports this module (closeStreamsForServer), so read its exports at call time.
  entries: {
    get: (id) => getAppServer(id),
    removing: (id) => isAppServerRemoving(id),
    token: (id) => getAppServerToken(id)
  },
  send: (owner, event: StreamRelayEvent) => owner.send('v2stream:event', event),
  alive: (owner) => !owner.isDestroyed(),
  watch: (owner) => {
    owner.once('destroyed', () => relay.ownerGone(owner, 'window closed'))
    // A reload or navigation drops the renderer's streams without destroying the WebContents.
    owner.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) relay.ownerGone(owner, 'window reloaded')
    })
    owner.on('render-process-gone', () => relay.ownerGone(owner, 'renderer gone'))
  }
})

/** Closes every stream for an app server entry (removed, or its URL changed); each page sees the close. */
export function closeStreamsForServer(serverEntryId: string, reason: string): void {
  relay.closeForServer(serverEntryId, reason)
}

const field = (payload: unknown, key: string): unknown =>
  payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined

export function registerStreamRelay(): void {
  ipcMain.handle('v2stream:open', (event, req: unknown): Promise<V2StreamOpenResult> =>
    relay.open(event.sender, {
      serverEntryId: field(req, 'serverEntryId') as string,
      path: field(req, 'path') as string,
      query: field(req, 'query') as string
    })
  )
  ipcMain.on('v2stream:send', (event, payload: unknown) =>
    relay.send(event.sender, field(payload, 'socketId'), field(payload, 'text'))
  )
  ipcMain.on('v2stream:ack', (event, payload: unknown) =>
    relay.ack(event.sender, field(payload, 'socketId'), field(payload, 'bytes'))
  )
  ipcMain.on('v2stream:close', (event, payload: unknown) => relay.close(event.sender, field(payload, 'socketId')))
}
