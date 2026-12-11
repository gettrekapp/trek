# @gettrek/plugin-sdk

Types and a build helper for [Trek](https://github.com/gettrekapp/trek) feature plugins: a plugin
installed on a trek-server, with a half that runs in the server's process and/or a half that runs in
Trek's windows.

The reference plugin is **`plugins/example-feature`** in Trek's repository ([on GitHub](https://github.com/gettrekapp/trek/tree/main/plugins/example-feature)): a worktree chip, a
settings page, a server handler, an MCP tool, a secret and a project setting. Copy it to start; its
README has the full rules (what a bundle may import, sizes, ids, secrets, MCP tool names).

## Install

```sh
npm install --save-dev @gettrek/plugin-sdk esbuild react @types/react
npm install --save-dev @types/node   # for a server half: the contract names Node types
```

React is only for types and the build: at run time the window gives the plugin its own React.

## Entries

| Import | What it holds |
|---|---|
| `@gettrek/plugin-sdk/client` | The window's half: `defineClientPlugin`, `usePluginHost`, `useProjectSettings` and the rest of the client contract (slots, host API, types) |
| `@gettrek/plugin-sdk/server` | trek-server's half: `defineServerPlugin`, `pluginError`, `PluginManifest` and the rest of the server contract (`setup(host)`, handlers, MCP tools, secrets, project settings) |
| `@gettrek/plugin-sdk/build` | `buildFeaturePlugin`, the esbuild helper below (Node only) |

At run time `/client` and `/server` are not bundled into your plugin: they read the contract Trek
provides (`globalThis.__trekPlugin` in the window, `globalThis.__trekServerPlugin` on the server).

## Layout

```
my-plugin/
  manifest.ts        the manifest: imported by both halves and by build.mjs
  client/index.tsx   export default defineClientPlugin({ manifest, slots: { … } })
  server/index.ts    export default defineServerPlugin({ manifest, setup(host) { … } })
  build.mjs
  tsconfig.json      "jsx": "react-jsx", "allowImportingTsExtensions": true, "noEmit": true,
                     "moduleResolution": "bundler"; type-check with tsc --noEmit (esbuild doesn't)
```

**One manifest module, imported by both halves and passed to `buildFeaturePlugin`.** Each bundle
carries the manifest it imports, and Trek refuses a bundle whose id or version is not the package's,
so the build fails when they differ (it runs each bundle's top-level code once in Node to read it).

## Build

```js
// build.mjs (Node 22.18 or newer, which imports manifest.ts directly)
import { buildFeaturePlugin } from '@gettrek/plugin-sdk/build'
import { manifest } from './manifest.ts'

await buildFeaturePlugin({ manifest, client: 'client/index.tsx', server: 'server/index.ts', outDir: 'dist' })
```

`buildFeaturePlugin` checks the manifest with trek-server's own checker, bundles `client.js` (an ES
module for the window) and `server.js` (one CommonJS file for Node; only Node's built-ins stay
`require`s), and writes `dist/manifest.json`, `dist/client.js`, `dist/server.js` and
`dist/<id>.trekplugin`. Either half may be left out. npm packages you import are bundled in.

## Install it on a server

```sh
trek-server plugin add dist                 # or a .trekplugin file, or an https URL of one
trek-server plugin list
trek-server plugin remove <id>
```

Add `--local` for the Trek app's own server. A `.trekplugin` can also be installed from the app
(Settings → Plugins → Install a plugin). A feature is off in every project until it is turned on
there, and each window asks to Allow its `client.js` before running it.

## Develop

```sh
trek-server plugin link dist                # the BUILT folder, with manifest.json
```

The server reads a linked plugin in place and reloads it when its files change: rebuild into `dist`
as you edit. **Each change to `client.js` changes its hash, so each window asks you to Allow again.**

## Versions

The SDK's major version is the plugin contract (`contract` in the manifest): `1.x` builds plugins
for contract 1. A Trek with another contract refuses them, and a new contract is a new major.
