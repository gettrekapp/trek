// @gettrek/plugin-sdk/build: types for build.mjs, the feature plugin build helper.

/** A feature plugin's manifest, as trek-server accepts it for an installed plugin. */
export interface FeaturePluginManifest {
  /** Lowercase letters, digits and -, starting with a letter, at most 32. */
  id: string
  /** Semver (1.2.3). */
  version: string
  name: string
  description: string
  type: 'feature'
  /** The plugin contract it was built for (the SDK's major version). */
  contract: number
  /** Secret names: the plugin's id, or `<id>-…`. */
  secrets?: readonly string[]
  /** Project setting keys the plugin owns, each of the kind "string". */
  projectSettings?: Readonly<Record<string, 'string'>>
  /** The oldest trek-server it runs on (semver). */
  requiresServer?: string
  /** Ignored, with a warning: an installed feature plugin starts off until turned on per project. */
  defaultEnabled?: boolean
}

export interface BuildFeaturePluginOptions {
  /** The manifest module both halves import: the build fails when a bundle declares another id or version. */
  manifest: FeaturePluginManifest
  /** The client entry (runs in the window); at least one of client and server. */
  client?: string
  /** The server entry (runs in trek-server's Node). */
  server?: string
  /** Where to write manifest.json, client.js, server.js and `<id>.trekplugin`. */
  outDir?: string
  /** esbuild's warnings and the helper's own, each prefixed with its file; default console.warn. */
  onWarning?: (message: string) => void
}

/** The `.trekplugin` package: the manifest the server reads, and the bundles. */
export interface FeaturePluginPackage {
  manifest: Omit<FeaturePluginManifest, 'defaultEnabled'>
  client?: string
  server?: string
}

export function buildFeaturePlugin(options: BuildFeaturePluginOptions): Promise<FeaturePluginPackage>
