// The app-wide trek-server (protocol v2) list: entries in userData/app-servers.json,
// tokens in safeStorage, and first, the synthetic Local entry (localServer.ts): never
// persisted, never edited or removed, its URL following the running local server and
// its token read from local.json by main. The renderer can set a token and ask whether
// one is set; no IPC call ever returns one. Main reads tokens for the relay, for Test and for
// its own connections (serverLinks.ts), whose statuses every window hears through
// `appServers:changed` (a snapshot with `hasToken`, never a token).
import { app, BrowserWindow, dialog, ipcMain, type MessageBoxOptions, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createSecretStore, writeFileAtomic } from './secrets'
import {
  addedServerName,
  mayAdoptToken,
  parseAppServers,
  reinsertAt,
  rejectDuplicateServer,
  pairingDeadline,
  pairingUrl,
  rejectLocalServerUrl,
  shouldClearToken,
  shouldRetryAfterTest,
  testTokenRefusal,
  validateServerInput,
  withRemoving,
  type AppServer,
  type RemovingEntry
} from './appServersRules'
import { SERVER_REMOVED_MESSAGE, globalSocketFactory, pairingLink } from '../shared/client/index.ts'
import { probeServer } from './appServerProbe'
import { closeForServer as closeRelaySockets } from './v2relay'
import { closeStreamsForServer } from './v2streamIpc'
import { closePortsForServer } from './portForwardIpc'
import { checkLocalServer, localEntry, localServerUrl, localToken, onLocalServerChanged } from './localServer'
import { LOCAL_ENTRY_ID } from './localServerRules'
import { isLocalEntryId, isLoopbackUrl, phoneAccessLabel, phonePairingAddress, sameServerUrl } from '../shared/appServerRules.ts'
import { createServerLinks, type ServerLinks, type ServerLinksDeps } from './serverLinks'
import { createServerUpdates, type ServerUpdates } from './serverUpdates'
import { NOT_CONNECTED, applyServerUpdate } from './applyServerUpdate'
import { attachFlow, reattachFlow, windowAttachProblem, workerAttachProblem, type AttachSide } from './workerAttachRules'
import type { PhoneAccess, UpdateStatus } from '../shared/protocolV2.ts'
import type { RegisteredServer } from '../shared/client/index.ts'
import type { AppServerInfo, AppServerPairing, AppServersChanged, AppServerTest } from '../shared/types'

/** Relay sockets, plugin streams and forwarded ports on an entry's old URL close; each page sees the sockets close. */
function closeForServer(serverEntryId: string, reason: string): void {
  closeRelaySockets(serverEntryId, reason)
  closeStreamsForServer(serverEntryId, reason)
  closePortsForServer(serverEntryId)
}

const FILE_NAME = 'app-servers.json'

const tokens = createSecretStore('app-server-tokens.json')

let servers: AppServer[] | null = null
/**
 * Entries a remove has taken out of the list but not yet off the disk. Until
 * then they are not "removed" to a window: main's snapshots still list them
 * and the relay refuses them only for now, so a remove whose write fails (and
 * puts the entry back) never leaves a window on "Server removed" for good.
 */
const removing = new Map<string, RemovingEntry>()
/** Main's own connections, from registerAppServerHandlers on */
let links: ServerLinks | null = null
/** Each remote server's update state, over main's connections (never Local's), from registerAppServerHandlers on */
let updates: ServerUpdates | null = null
/** Hears every change of the list (a rename relabels the attention entries) */
let listChanged: (() => void) | null = null
/** The server project a window shows (windows.ts), for attaching workers; null for an empty window */
let windowTarget: ((contents: WebContents) => { serverEntryId: string; projectId: string } | null) | null = null

/** To every window; one closing meanwhile (or failing the send) never stops the rest. */
function broadcast(snapshot: AppServersChanged): void {
  listChanged?.()
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('appServers:changed', snapshot)
    } catch (err) {
      console.warn('trek: could not send appServers:changed to a window', err)
    }
  }
}

/**
 * After every change to the list or a token: main's connections follow, and
 * every window hears of it, before the change's own IPC reply.
 */
function linksFollow(): Promise<void> {
  return links?.sync() ?? Promise.resolve()
}

function filePath(): string {
  return join(app.getPath('userData'), FILE_NAME)
}

/** A missing file is an empty list; an unreadable or corrupt one is set aside (not overwritten) and the list starts empty. */
function loaded(): AppServer[] {
  if (servers) return servers
  const path = filePath()
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(raw)) throw new Error('not a list')
    servers = parseAppServers(raw)
  } catch (err) {
    servers = []
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      const aside = `${path}.corrupt-${Date.now()}`
      try {
        renameSync(path, aside)
        console.warn(`trek: ${FILE_NAME} could not be read (${err instanceof Error ? err.message : String(err)}); moved it to ${aside}`)
      } catch (renameErr) {
        console.warn(`trek: ${FILE_NAME} could not be read, nor moved aside`, err, renameErr)
      }
    }
  }
  return servers
}

/** Every write goes through this chain, so concurrent saves never interleave. */
let writeChain: Promise<unknown> = Promise.resolve()

function persist(): Promise<void> {
  const snapshot = JSON.stringify(loaded(), null, 2)
  const run = writeChain.then(() => writeFileAtomic(filePath(), snapshot))
  writeChain = run.catch(() => undefined)
  return run
}

/** The list as the app shows it: Local first (unless the supervisor is off), then the saved entries. */
function listed(): AppServer[] {
  const local = localEntry()
  return local ? [local, ...loaded()] : loaded()
}

export function getAppServer(id: string): AppServer | undefined {
  const found = listed().find((s) => s.id === id)
  return found ? { ...found } : undefined
}

/** A remove of the entry is in progress (see `removing`). */
export function isAppServerRemoving(id: string): boolean {
  return removing.has(id)
}

/** The list as main's connections and their snapshots see it: with the entries a remove has not yet written. */
function linkEntries(): AppServer[] {
  const local = localEntry()
  const saved = withRemoving(loaded(), removing.values())
  return local ? [local, ...saved] : saved
}

/** Main-only: never return this over IPC. Local's is read from local.json (localServer.ts). */
export async function getAppServerToken(id: string): Promise<string | null> {
  return isLocalEntryId(id) ? localToken() : tokens.get(id)
}

async function info(server: AppServer): Promise<AppServerInfo> {
  const { local: _local, ...entry } = server
  return { ...entry, hasToken: !!(await getAppServerToken(server.id)) }
}

/** Save, setToken and remove refuse the Local entry: the supervisor owns it. */
function refuseLocal(id: unknown, what: string): void {
  if (isLocalEntryId(id)) throw new Error(`The Local server cannot be ${what}`)
}

function requireId(id: unknown): string {
  if (typeof id !== 'string' || !id) throw new Error('id is required')
  return id
}

function requireKnown(id: unknown): AppServer {
  const server = listed().find((s) => s.id === requireId(id))
  if (!server) throw new Error('Unknown server')
  return server
}

async function save(input: unknown): Promise<AppServerInfo> {
  if (!input || typeof input !== 'object') throw new Error('server details are required')
  const { id, name, url, token } = input as Record<string, unknown>
  const valid = validateServerInput({ name, url })
  if (token !== undefined && token !== null && typeof token !== 'string') throw new Error('token must be a string')
  const tokenGiven = typeof token === 'string' && token !== ''
  const isNew = id === undefined || id === null || id === ''
  refuseLocal(id, 'edited')
  const before = isNew ? null : { ...requireKnown(id) }
  rejectDuplicateServer(loaded(), valid.url, before ? before.id : null)
  rejectLocalServerUrl(valid.url, localServerUrl())
  const entryId = before ? before.id : randomUUID()
  const urlChanged = !!before && before.url !== valid.url

  // The in-memory change and the token write start in the same synchronous step:
  // the secret store runs gets after queued sets, so a relay open that reads the
  // new URL also reads the new token, and one that read the old URL sees the URL
  // change after its token read and refuses (v2relay). No token crosses origins.
  const list = loaded()
  let entry: AppServer
  if (before) {
    entry = list.find((s) => s.id === entryId)!
    entry.name = valid.name
    entry.url = valid.url
  } else {
    entry = { id: entryId, ...valid }
    list.push(entry)
  }
  const rollback = (): void => {
    if (before) {
      entry.name = before.name
      entry.url = before.url
    } else {
      const index = list.indexOf(entry)
      if (index >= 0) list.splice(index, 1)
    }
  }

  // Whatever happens from here (a rolled-back change included), main's connections follow
  // the list as it ends up.
  try {
    // A stored token never follows the URL to another origin (unless this call brings its own).
    try {
      if (tokenGiven) await tokens.set(entryId, token as string)
      else if (before && shouldClearToken(before.url, valid.url, false)) await tokens.set(entryId, null)
    } catch (err) {
      // The token write failed, so the old token (if any) is still the stored one: back to the old URL.
      rollback()
      throw err
    }

    // Removed while the token was written: it stays removed, and so does its token.
    if (before && !list.includes(entry)) {
      await tokens.set(entryId, null)
      throw new Error(SERVER_REMOVED_MESSAGE)
    }
    try {
      await persist()
    } catch (err) {
      // Roll back the in-memory change, and never leave a new token on the old URL
      // (the clear is queued in the same step as the URL goes back).
      const clear = tokenGiven && (!before || shouldClearToken(before.url, valid.url, false))
      rollback()
      if (clear) await tokens.set(entryId, null).catch(() => undefined)
      throw err
    }
    // Open relay sockets still point at the old URL; the SDK reconnects to the new one.
    if (urlChanged) closeForServer(entryId, 'server address changed')
  } finally {
    await linksFollow()
  }
  return info(entry)
}

async function setToken(id: unknown, token: unknown): Promise<void> {
  refuseLocal(id, 'given a token')
  const server = requireKnown(id)
  if (token !== null && token !== undefined && typeof token !== 'string') throw new Error('token must be a string')
  await tokens.set(server.id, token ? token : null)
  await linksFollow()
}

async function remove(id: unknown): Promise<void> {
  const key = requireId(id)
  refuseLocal(key, 'removed')
  const list = loaded()
  const index = list.findIndex((s) => s.id === key)
  const [gone] = index >= 0 ? list.splice(index, 1) : []
  if (gone) {
    // Until it is off the disk, the broadcasts (a status change meanwhile included) still list it.
    removing.set(key, { entry: gone, index })
    // Main's own connection stops now, not reconnecting with the cached token meanwhile;
    // if the remove fails, the sync below brings it back.
    links?.drop(key)
  }
  closeForServer(key, 'server removed')
  try {
    // An unknown id still has any stray token cleared, and nothing to write.
    await tokens.set(key, null)
    if (gone) await persist()
  } catch (err) {
    // The token clear or the write failed: still on disk, so back in the list (with its
    // token, if the clear is what failed).
    if (gone) reinsertAt(list, index, gone)
    throw err
  } finally {
    // Back in the list, or gone for good: in the same step, so no snapshot misses or doubles it.
    if (gone) removing.delete(key)
    await linksFollow()
  }
}

/**
 * One-shot v2 connection check through the 3a SDK; the connection is always closed.
 * The token goes only to the URL the entry had when it was read: a save that
 * re-points the entry meanwhile (or a remove) refuses this Test instead.
 */
async function test(id: unknown): Promise<AppServerTest> {
  const { id: key, url } = requireKnown(id)
  const token = await getAppServerToken(key)
  const refused = testTokenRefusal(url, getAppServer(key))
  if (refused) return refused
  if (!token) return { status: 'needs-auth', message: 'No token set' }

  const result = await probeServer({ url, token, createSocket: globalSocketFactory, clientVersion: app.getVersion() })
  // The server takes this token now (added there, or the server upgraded): main's own
  // connection, if stuck in needs-auth or incompatible, reconnects at once, unthrottled;
  // unless the entry was re-pointed or is being removed while the probe ran.
  if (shouldRetryAfterTest(result, url, getAppServer(key), removing.has(key))) links?.retry(key)
  return result
}

/** The saved entries (not Local), for the importer's matching by origin. */
export function savedAppServers(): AppServer[] {
  return loaded().map((s) => ({ ...s }))
}

/**
 * Main-only (the importer): a new entry for a legacy server the user agreed to add, with the
 * v1 token carried over when one was stored for its origin (or none). Goes through Save's checks.
 */
export async function addAppServer(name: string, url: string, token: string | null): Promise<AppServerInfo> {
  // The file's name for the server is free text: Save's limit, or the URL's host.
  return save({ name: addedServerName(name, url), url, token })
}

/**
 * Main-only (the importer): stores `token` for a saved entry that has none, so a legacy server's
 * token follows its project. `url` is the address the token was matched to (adoptableToken): an
 * entry re-pointed meanwhile gets nothing. An entry's own token is never replaced. True when stored.
 */
export async function adoptAppServerToken(id: string, url: string, token: string): Promise<boolean> {
  refuseLocal(id, 'given a token')
  // The URL check and the store's set-if-absent are queued in the same synchronous step, as Save
  // does: a token the user set (or another adoption) queued before it is never overwritten, and a
  // Save that re-points the entry or a remove queued after it clears it.
  if (!mayAdoptToken(id, getAppServer(id), url)) return false
  const stored = await tokens.setIfAbsent(id, token)
  if (stored) await linksFollow()
  return stored
}

/**
 * "Pair a phone…" (6a): asks the server, over main's own connection, for a one-time pairing code.
 * The window gets the code, its expiry and the address the phone is to use: never a token. For a
 * remote server that is the URL this app uses (refused when it is loopback: a phone can't reach
 * it); for the Local server, its phone listener's address (refused while there is none). Refused
 * for a server whose welcome doesn't list `pairing`.
 */
async function pairPhone(id: unknown): Promise<AppServerPairing> {
  const server = requireKnown(id)
  const local = isLocalEntryId(server.id)
  if (!local && isLoopbackUrl(server.url)) throw new Error('A phone cannot reach a server at a loopback address (localhost or 127.0.0.1)')
  const link = links?.get(server.id)
  const welcome = link?.connection.welcome
  if (!link || link.connection.status !== 'connected' || !welcome) throw new Error('Not connected to this server')
  if (!welcome.capabilities.includes('pairing')) throw new Error('This server does not pair phones; update it')
  let url: string
  if (local) {
    const access = await localPhoneLink().connection.request('phoneAccess.get', {})
    const address = phonePairingAddress(access)
    if (address === null) throw new Error(access.enabled ? phoneAccessLabel(access) : 'Turn on "Allow phones over Tailscale" first')
    url = address
  } else {
    url = pairingUrl(server.url)
  }
  const created = await link.connection.request('pairing.create', { name: '' })
  // The countdown runs on this machine's clock: the server's may be off.
  const expiresAt = pairingDeadline(created, Date.now())
  return { url, code: created.code, expiresAt, link: pairingLink(url, created.code) }
}

/** The window's own project, checked against the ids a renderer names: a refusal reason, or null. */
function windowRefusal(sender: WebContents, homeEntryId: string, projectId: string, workerEntryId: string): string | null {
  return windowAttachProblem(windowTarget?.(sender) ?? null, homeEntryId, projectId, workerEntryId)
}

/**
 * Worker servers (1b): the window's own entry (home) and the entry to attach (worker), both connected
 * over main's links and fit to pair (workerAttachRules). The renderer names entries, never a token.
 * The window is checked first, before the entries are even looked up.
 */
function workerPair(
  sender: WebContents,
  homeEntryId: unknown,
  projectId: unknown,
  workerEntryId: unknown
): { home: RegisteredServer; worker: RegisteredServer; homeEntry: AppServer; workerEntry: AppServer; projectId: string } {
  const homeId = requireId(homeEntryId)
  const workerId = requireId(workerEntryId)
  if (typeof projectId !== 'string' || projectId === '') throw new Error('No project named')
  const refused = windowRefusal(sender, homeId, projectId, workerId)
  if (refused) throw new Error(refused)
  const homeEntry = requireKnown(homeId)
  const workerEntry = requireKnown(workerId)
  if (isAppServerRemoving(homeEntry.id) || isAppServerRemoving(workerEntry.id)) throw new Error('That server is being removed')
  const home = links?.get(homeEntry.id)
  const worker = links?.get(workerEntry.id)
  const sideOf = (link: RegisteredServer | undefined, url: string): AttachSide => ({
    url,
    connected: link?.connection.status === 'connected' && !!link.connection.welcome,
    capabilities: link?.connection.welcome?.capabilities ?? [],
    serverId: link?.connection.welcome?.serverId
  })
  const problem = workerAttachProblem({ home: sideOf(home, homeEntry.url), worker: sideOf(worker, workerEntry.url) })
  if (problem || !home || !worker) throw new Error(problem ?? 'Not connected')
  return { home, worker, homeEntry, workerEntry, projectId }
}

/** The mint on the worker for home, and the window check again just before home is called. */
function handOverDeps(sender: WebContents, pair: ReturnType<typeof workerPair>) {
  const welcome = pair.home.connection.welcome
  if (!welcome) throw new Error("Not connected to this window's server")
  return {
    workerName: pair.workerEntry.name,
    windowProblem: () =>
      windowRefusal(sender, pair.homeEntry.id, pair.projectId, pair.workerEntry.id) ??
      (isAppServerRemoving(pair.homeEntry.id) || isAppServerRemoving(pair.workerEntry.id) ? 'That server is being removed' : null),
    mint: () => pair.worker.connection.request('server.mintWorkerToken', { homeServerId: welcome.serverId, homeName: welcome.serverName || 'Trek' })
  }
}

/**
 * Worker servers (1b): mints a worker token on `workerEntryId` and hands it to home; the window only
 * gets the id. The token stays in main: never logged, never returned, scrubbed from every error.
 */
async function attachWorker(sender: WebContents, homeEntryId: unknown, projectId: unknown, workerEntryId: unknown): Promise<{ workerId: string }> {
  const pair = workerPair(sender, homeEntryId, projectId, workerEntryId)
  return attachFlow({
    ...handOverDeps(sender, pair),
    home: (token) => pair.home.connection.request('project.attachWorker', { projectId: pair.projectId, url: pair.workerEntry.url, token })
  })
}

/**
 * Re-attach a worker whose token was refused: a new token from the same server, the entry kept.
 * `workerUrl` is the worker's saved address on home (Project.workers[].url): the chosen entry must
 * be at that address, else no token is minted.
 */
async function reattachWorker(
  sender: WebContents,
  homeEntryId: unknown,
  projectId: unknown,
  workerId: unknown,
  workerEntryId: unknown,
  workerUrl: unknown
): Promise<void> {
  if (typeof workerId !== 'string' || workerId === '') throw new Error('No worker named')
  if (typeof workerUrl !== 'string' || workerUrl === '') throw new Error("No worker address named")
  const pair = workerPair(sender, homeEntryId, projectId, workerEntryId)
  if (!sameServerUrl(workerUrl, pair.workerEntry.url)) throw new Error(`That worker was attached at ${workerUrl}: pick the server saved with that address`)
  await reattachFlow({
    ...handOverDeps(sender, pair),
    home: (token) => pair.home.connection.request('project.reattachWorker', { projectId: pair.projectId, workerId, token })
  })
}

/** Main's connection to the Local server, for `phoneAccess.*`: refused unless it is connected and has phone access. */
function localPhoneLink(): RegisteredServer {
  const link = links?.get(LOCAL_ENTRY_ID)
  const welcome = link?.connection.welcome
  if (!link || link.connection.status !== 'connected' || !welcome) throw new Error('The Local server is not running')
  if (!welcome.capabilities.includes('phoneAccess')) throw new Error('This Local server is older than this Trek: restart it to pair a phone')
  return link
}

/** The panel's switch, port and address. Only those three fields go on; the server checks each. */
function setPhoneAccess(patch: unknown): Promise<PhoneAccess> {
  const p = patch !== null && typeof patch === 'object' ? (patch as Record<string, unknown>) : {}
  const params: { enabled?: boolean; port?: number; url?: string | null } = {}
  if (typeof p.enabled === 'boolean') params.enabled = p.enabled
  if (typeof p.port === 'number') params.port = p.port
  if (typeof p.url === 'string' || p.url === null) params.url = p.url
  return localPhoneLink().connection.request('phoneAccess.set', params)
}

/** Revoke on a paired phone: its token is removed, its connections close. */
async function revokePhone(name: unknown): Promise<boolean> {
  if (typeof name !== 'string' || name === '') throw new Error('No phone named')
  return (await localPhoneLink().connection.request('phoneAccess.revoke', { name })).revoked === true
}

/** The Local server's phone access changed: every window's pairing panel follows. */
function broadcastPhoneAccess(access: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('appServers:phoneAccessChanged', access)
    } catch (err) {
      console.warn('trek: could not send appServers:phoneAccessChanged to a window', err)
    }
  }
}

/**
 * The panel's New code, or the panel closing (6a): the server drops the code it gave, so a QR
 * left on screen (or a code asked for twice by React's StrictMode) redeems nothing. Best effort:
 * false when it can't be told (not connected, or the code was spent or expired already).
 */
async function cancelPairing(id: unknown, code: unknown): Promise<boolean> {
  if (typeof code !== 'string' || code === '' || code.length > 64) return false
  if (typeof id !== 'string') return false
  const link = links?.get(id)
  if (!link || link.connection.status !== 'connected' || !link.connection.welcome?.capabilities.includes('pairing')) return false
  try {
    return (await link.connection.request('pairing.cancel', { code })).cancelled === true
  } catch {
    return false
  }
}

/** The Local server is the app's own: it is updated with Trek, never over the protocol. */
function refuseLocalUpdate(id: string): void {
  if (isLocalEntryId(id)) throw new Error('The Local server is updated with Trek')
}

/**
 * "Check for Update" on a server's row: the server reads its release feed now, over main's own
 * connection. What it found reaches every window with the links; the answer is for the row that asked.
 */
async function checkUpdate(id: unknown): Promise<UpdateStatus> {
  const server = requireKnown(id)
  refuseLocalUpdate(server.id)
  if (!updates) throw new Error(NOT_CONNECTED)
  try {
    return await updates.check(server.id)
  } finally {
    // What the check changed has reached the windows before its answer (or its error) does.
    updates.flush()
  }
}

/**
 * "Update" on a server's row: reads the server's status now, asks in a sheet on the window that
 * asked, then has the server install its latest release (applyServerUpdate.ts: the question and
 * the version sent come from that one answer). `started` is false when the user cancelled.
 */
async function applyUpdate(sender: WebContents, id: unknown): Promise<{ started: boolean }> {
  const server = requireKnown(id)
  refuseLocalUpdate(server.id)
  if (!updates) throw new Error(NOT_CONNECTED)
  const following = updates
  // What reading the status changed has reached the windows before the answer (or the error) does.
  return applyServerUpdate(server.id, {
    entry: (entryId) => {
      const entry = listed().find((s) => s.id === entryId)
      const link = links?.get(entryId)
      return entry && link ? { name: entry.name, link, connected: link.connection.status === 'connected' } : undefined
    },
    updates,
    ask: async (confirm) => {
      const options: MessageBoxOptions = {
        type: 'question',
        message: confirm.message,
        detail: confirm.detail,
        buttons: confirm.buttons,
        defaultId: 0,
        cancelId: 1
      }
      const win = BrowserWindow.fromWebContents(sender)
      const { response } = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
      return response === 0
    }
  }).finally(() => following.flush())
}

/** Quit: main's connections close for good. */
export function closeServerLinks(): void {
  links?.close()
}

/** Main's own connection to the entry (attention's dismiss goes on it); never handed to a window. */
export function serverLink(id: string): RegisteredServer | undefined {
  return links?.get(id)
}

/** `hooks`: the attention aggregator hears of each connection made and gone, and of each list change. */
export function registerAppServerHandlers(
  hooks: Pick<ServerLinksDeps, 'linked' | 'unlinked'> & {
    listChanged?: () => void
    windowTarget?: (contents: WebContents) => { serverEntryId: string; projectId: string } | null
  } = {}
): void {
  listChanged = hooks.listChanged ?? null
  windowTarget = hooks.windowTarget ?? null
  // A server's update state changed: every window hears the links again (under a new seq).
  const following = createServerUpdates({ changed: () => links?.refresh() })
  updates = following
  links = createServerLinks({
    entries: linkEntries,
    token: getAppServerToken,
    createSocket: globalSocketFactory,
    clientVersion: app.getVersion(),
    changed: broadcast,
    linked: (id, registered) => {
      // main's connection to Local going down is the first sign of a restart or crash elsewhere.
      if (isLocalEntryId(id)) {
        registered.connection.on('status', ({ status }) => {
          if (status !== 'connected') checkLocalServer()
        })
        registered.connection.on('event', (event) => {
          if (event.event === 'phoneAccess.changed') broadcastPhoneAccess(event.payload)
        })
      } else {
        // Local is updated with the app: nothing is asked of it, nothing is shown for it.
        following.follow(id, registered.connection)
      }
      hooks.linked?.(id, registered)
    },
    unlinked: (id) => {
      following.forget(id)
      hooks.unlinked?.(id)
    },
    extra: (id) => ({ update: following.statusOf(id), updateRestarting: following.restartingOf(id), updateWitnessed: following.witnessedOf(id) })
  })
  const ready = links.sync()
  // Local's server changed (started, stopped, restarted): main's connection follows its URL and
  // token, every window hears the new status, and relay sockets still on the old URL close.
  let localUrl = localEntry()?.url
  onLocalServerChanged(() => {
    const url = localEntry()?.url
    if (url !== localUrl) closeForServer(LOCAL_ENTRY_ID, 'local server restarted')
    localUrl = url
    void linksFollow()
  })
  // A token added on the server, or the server upgraded, has no event here: a window coming
  // to the front retries the connections stuck in needs-auth or incompatible (throttled).
  app.on('browser-window-focus', () => {
    links?.retryStuck()
    checkLocalServer()
  })
  ipcMain.handle('appServers:links', async () => {
    await ready
    return links!.snapshot()
  })
  ipcMain.handle('appServers:list', async () => Promise.all(listed().map(info)))
  ipcMain.handle('appServers:save', (_event, input: unknown) => save(input))
  ipcMain.handle('appServers:setToken', (_event, id: unknown, token: unknown) => setToken(id, token))
  ipcMain.handle('appServers:remove', (_event, id: unknown) => remove(id))
  ipcMain.handle('appServers:test', (_event, id: unknown) => test(id))
  ipcMain.handle('appServers:pairPhone', (_event, id: unknown) => pairPhone(id))
  ipcMain.handle('appServers:attachWorker', (event, homeEntryId: unknown, projectId: unknown, workerEntryId: unknown) =>
    attachWorker(event.sender, homeEntryId, projectId, workerEntryId)
  )
  ipcMain.handle(
    'appServers:reattachWorker',
    (event, homeEntryId: unknown, projectId: unknown, workerId: unknown, workerEntryId: unknown, workerUrl: unknown) =>
      reattachWorker(event.sender, homeEntryId, projectId, workerId, workerEntryId, workerUrl)
  )
  ipcMain.handle('appServers:cancelPairing', (_event, id: unknown, code: unknown) => cancelPairing(id, code))
  ipcMain.handle('appServers:phoneAccess', () => localPhoneLink().connection.request('phoneAccess.get', {}))
  ipcMain.handle('appServers:setPhoneAccess', (_event, patch: unknown) => setPhoneAccess(patch))
  ipcMain.handle('appServers:revokePhone', (_event, name: unknown) => revokePhone(name))
  ipcMain.handle('appServers:checkUpdate', (_event, id: unknown) => checkUpdate(id))
  ipcMain.handle('appServers:applyUpdate', (event, id: unknown) => applyUpdate(event.sender, id))
}
