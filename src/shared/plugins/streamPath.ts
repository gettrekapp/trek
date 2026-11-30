// A plugin stream's URL path and query (iOS Simulator S1b-1): the server serves `/<plugin id>/<name>` (PROTOCOL.md,
// "Plugin stream sockets"); clients build the path here so a plugin can only reach its own streams.
// PLUGIN_ID_RE matches manifest.ts's PLUGIN_ID_RE and the regex in server/src/plugins/registry.ts `stream()`.
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,31}$/
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

export function streamPath(pluginId: string, name: string): string {
  if (!PLUGIN_ID_RE.test(pluginId)) throw new Error(`bad plugin id ${JSON.stringify(pluginId)}`)
  if (!NAME_RE.test(name)) throw new Error(`bad stream name ${JSON.stringify(name)}`)
  return `/${pluginId}/${name}`
}

export function streamQuery(query: Record<string, unknown>): string {
  const entries = Object.entries(query)
  if (entries.length > 16) throw new Error('too many query keys')
  const params = new URLSearchParams()
  for (const [key, value] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!KEY_RE.test(key)) throw new Error(`bad query key ${JSON.stringify(key)}`)
    if (typeof value !== 'string' || value.length > 512) throw new Error(`bad query value for ${key}`)
    params.append(key, value)
  }
  return params.toString()
}
