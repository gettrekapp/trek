// The renderer's one ServerRegistry (3a SDK) over the main-process relay. Each
// registered "url" is the app-server entry id: main looks up the real URL and
// injects the stored token into hello, so the SDK's token is always ''. After a
// token change or a URL save, call `connection.reconnect()` on the entry.
import { ServerRegistry, type RegisteredServer } from '../../../shared/client/index.ts'
import { ipcSocketFactory } from './ipcSocket.ts'
import { CLIENT_CAPABILITIES } from '../../../shared/protocolV2.ts'
import { version } from '../../../../package.json'

let registry: ServerRegistry | null = null

/** The hello's client name and version: the window's connection's, and its plugin streams' (pluginStream.ts) */
export const CLIENT_NAME = 'trek-desktop'
export const CLIENT_VERSION: string = version

function servers(): ServerRegistry {
  registry ??= new ServerRegistry({
    createSocket: ipcSocketFactory(window.api.v2Socket),
    client: CLIENT_NAME,
    clientVersion: CLIENT_VERSION,
    // F1: rows go by worktree id here, so the server sends worker rows at home's paths too
    capabilities: CLIENT_CAPABILITIES
  })
  return registry
}

/** The registered server for this entry, connecting it if it isn't registered yet. */
export function connectServerEntry(entryId: string): RegisteredServer {
  const reg = servers()
  return reg.get(entryId) ?? reg.add({ id: entryId, url: entryId, token: '' })
}

/** The registered server if any, without connecting. */
export function registeredServerEntry(entryId: string): RegisteredServer | undefined {
  return registry?.get(entryId)
}

/** Closes and forgets the entry's connection (for example once the entry is removed). */
export function dropServerEntry(entryId: string): void {
  registry?.remove(entryId)
}
