// The plugins.* protocol methods of installed plugins (theme plugins phase 1): a client reads a
// plugin's bundle, installs or removes one, and reads their state (`plugins.status`) or loads a
// failed one again (`plugins.retry`). Any signed-in connection may ask, as for
// `update.apply`: a token already holds shell-level power on this machine. The server runs a
// feature plugin's server.js once it is installed; a client runs a client.js once its user allows
// it. `plugins.remoteInstall:
// false` in the config leaves installing to the command on the machine.
import { PLUGIN_ID_RE } from '../../../src/shared/plugins/manifest.ts'
import { codedError } from '../errors.ts'
import type { V2Context } from '../v2.ts'
import { presenceOf } from './installed.ts'
import { fetchPluginPackage, parsePluginPackageText, shownUrl } from './source.ts'

type Handler = (params: any, ctx: V2Context) => unknown

function installed(ctx: V2Context): NonNullable<V2Context['installed']> {
  if (!ctx.installed) throw codedError('NOT_FOUND', 'This server does not keep installed plugins')
  return ctx.installed
}

/** The same, on a server that takes installs from its clients. */
function writable(ctx: V2Context): NonNullable<V2Context['installed']> {
  const service = installed(ctx)
  if (!service.remoteInstall()) {
    throw codedError('NOT_FOUND', 'This server does not install or remove plugins for a client (plugins.remoteInstall is false in its config): run `trek-server plugin add` or `trek-server plugin remove` on its machine')
  }
  return service
}

const MAX_URL_CHARS = 2048

/** Who changed what is installed, in the server's log: any token may, and a plugin is code this server or its clients will run. */
function logChange(ctx: V2Context, what: string): void {
  const log = ctx.installed?.log ?? console.log
  // Quoted as JSON: a token's name is its owner's text, and stays on its line.
  log(`[plugins] token ${JSON.stringify(ctx.tokenName ?? '')} ${what}`)
}

/** The `id` asked about: a plugin id by its form, so a message that names it sends back nothing else. */
function idOf(p: unknown): string {
  const id = (p as { id?: unknown } | null)?.id
  if (typeof id !== 'string' || !id) throw codedError('BAD_REQUEST', 'id is required')
  if (!PLUGIN_ID_RE.test(id)) throw codedError('BAD_REQUEST', 'id is not a plugin id')
  return id
}

export const pluginInstallHandlers: Record<string, Handler> = {
  'plugins.bundle': (p, ctx) => {
    const id = idOf(p)
    const bundle = installed(ctx).store.bundle(id)
    if (!bundle) throw codedError('NOT_FOUND', `No installed plugin with id "${id}"`)
    return bundle
  },
  'plugins.install': async (p, ctx) => {
    const service = writable(ctx)
    const url: unknown = p?.url
    const text: unknown = p?.package
    if ((url === undefined) === (text === undefined)) throw codedError('BAD_REQUEST', 'Give one of url or package')
    if (url !== undefined && typeof url !== 'string') throw codedError('BAD_REQUEST', 'url must be a string')
    if (typeof url === 'string' && url.length > MAX_URL_CHARS) throw codedError('BAD_REQUEST', 'url is longer than 2,048 characters')
    if (text !== undefined && typeof text !== 'string') throw codedError('BAD_REQUEST', "package must be a string (the .trekplugin file's text)")
    const pkg = typeof url === 'string' ? await fetchPluginPackage(url, service.fetch) : parsePluginPackageText(text as string)
    const plugin = service.store.add(pkg)
    const presence = presenceOf(plugin)
    // A theme has one bundle; a feature plugin may have either half or both, each named (none when absent).
    const hashes = plugin.manifest.type === 'feature' ? `client ${plugin.sha256 ?? 'none'} server ${plugin.serverSha256 ?? 'none'}` : `sha256 ${plugin.sha256}`
    logChange(ctx, `installed ${presence.id} ${presence.version} (${hashes}) from ${typeof url === 'string' ? shownUrl(url) : 'a package'}`)
    return presence
  },
  'plugins.remove': (p, ctx) => {
    const service = writable(ctx)
    const id = idOf(p)
    if (!service.store.remove(id)) throw codedError('NOT_FOUND', `No installed plugin with id "${id}"`)
    logChange(ctx, `removed ${id}`)
    return {}
  },
  'plugins.status': (_p, ctx) => ({ plugins: installed(ctx).runtime?.status() ?? [] }),
  'plugins.retry': (p, ctx) => {
    const runtime = installed(ctx).runtime
    if (!runtime) throw codedError('NOT_FOUND', 'This server does not run installed plugins')
    const id = idOf(p)
    const status = runtime.retry(id)
    logChange(ctx, `retried ${id}: ${status.state}${status.reason ? ` (${status.reason})` : ''}`)
    return status
  }
}
