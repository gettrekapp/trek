// Keeps the window's loaded feature plugins in step (installable feature plugins 0b): the server's
// listed features, this app's allowed hashes for the window's server, and a reconnect (a load that
// failed while the link was down goes again). Renders nothing: the plugins mount through PluginHost.
import { useEffect, useSyncExternalStore } from 'react'
import { getBackend, subscribeBackend } from '../backend'
import { useAppStore } from '../store'
import { useAppSettings } from '../useAppSettings'
import { installedFeatures } from './installedFeatures'
import { exposePluginGlobals } from './pluginGlobals'
import { welcomeKey } from './PluginHost'
import { BUILTIN_CLIENT_PLUGIN_IDS, featureLoads, setFeatureBackend } from './windowPlugins'

const NONE: Readonly<Record<string, string>> = Object.freeze({})

export function InstalledFeaturesHost(): null {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const welcome = useSyncExternalStore(subscribeBackend, welcomeKey)
  const serverWindow = useAppStore((s) => s.serverWindow)
  const settings = useAppSettings()
  const byServer = settings?.allowedPlugins
  const allowed = (serverWindow && byServer && Object.hasOwn(byServer, serverWindow.serverEntryId) ? byServer[serverWindow.serverEntryId] : undefined) ?? NONE
  const allowedKey = JSON.stringify(allowed)
  useEffect(() => {
    exposePluginGlobals()
    setFeatureBackend(backend)
    const presence = backend.plugins.projectId ? backend.plugins.welcome()?.plugins : undefined
    featureLoads.sync(backend, installedFeatures(presence, BUILTIN_CLIENT_PLUGIN_IDS), allowed)
    // `welcome` stands for the server's list, `allowedKey` for `allowed`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, welcome, allowedKey])
  useEffect(() => {
    // Subscribed once the welcome is in: onConnected listens on the connection registered then (as ThemeHost).
    if (!welcome) return
    return backend.plugins.onConnected(() => {
      for (const [id, state] of Object.entries(featureLoads.states())) if (state.kind !== 'loading') featureLoads.retry(id)
    })
  }, [backend, welcome])
  return null
}
