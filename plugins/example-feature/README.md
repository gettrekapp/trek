# Example feature

The reference feature plugin, and the fixture Trek's tests install. It is not built into Trek: it is
installed on a server like any other feature plugin. Copy this folder to start your own.

## What a feature plugin is

A package with a manifest (`"type": "feature"`) and one or both halves, each built from
`@gettrek/plugin-sdk`:

- **client** (`client.js`): React components for the window's slots (`defineClientPlugin` from
  `@gettrek/plugin-sdk/client`). They reach the server half with `usePluginHost().request(name, params)`,
  which calls the handler `<id>.<name>`.
- **server** (`server.js`): `defineServerPlugin` from `@gettrek/plugin-sdk/server`. `setup(host)`
  returns its handlers, MCP tools and the rest of `PluginInstance`.

The manifest fields an installed feature keeps: `id`, `version`, `name`, `description`, `type`,
`contract`, `requiresServer`, `secrets` and `projectSettings`. `defaultEnabled` is ignored.

This example has a worktree chip (`worktreeChip` slot) showing the project's greeting and whether
the server half answered, a settings page (`settings` slot) to edit the greeting and set or clear
the secret, the handlers `example-feature.greet`, `setSecret` and `clearSecret` (which call
`host.changed()`, so every window re-reads through `host.onChanged`), and the MCP tool
`example_feature_echo`.

## Build

In Trek's repository:

```sh
npm run build:example-feature   # → plugins/example-feature/dist/ (gitignored)
```

In a project of your own, `import { buildFeaturePlugin } from '@gettrek/plugin-sdk/build'` where
`build.mjs` imports it from `packages/plugin-sdk`. It checks the manifest with trek-server's own
checker and writes `manifest.json`, `client.js`, `server.js` and `<id>.trekplugin`. Pass it the same
manifest module both halves import: it refuses bundles that declare another id or version. You need:

- devDependencies: `@gettrek/plugin-sdk`, `react`, `@types/react`, `esbuild`, and `@types/node`
  for a server half (the contract names Node types);
- a Node that strips TypeScript types (22.18 or newer), because `build.mjs` imports `manifest.ts`;
- a `tsconfig.json` like this folder's (`"jsx": "react-jsx"`, `"allowImportingTsExtensions": true`,
  `"noEmit": true`, `"moduleResolution": "bundler"`); type-check with `npx tsc -p .`, since esbuild
  does not.

## Install

- `trek-server plugin add <folder|file.trekplugin|https URL>` (`--local` for the Trek app's own
  server), or
- Settings → Plugins → Install a plugin, with a URL or a `.trekplugin` file.

A feature is **off in every project** until it is turned on there (Settings → Plugins). Each window
asks to **Allow** a plugin's `client.js` before it runs it.

## Develop

Link the **built** folder, the one with `manifest.json`, `client.js` and `server.js`:

```sh
trek-server plugin link plugins/example-feature/dist
```

The server reads it in place and reloads the plugin when its files change, so rebuild into it as you
edit. **Each change to `client.js` changes its hash, so the app asks to Allow it again.**

## Rules

- **The server half runs inside trek-server's process, with the server's full access** (files,
  programs, network). Installing it on a server is the trust decision; there is no sandbox.
- Import only `react`, `react/jsx-runtime`, `@gettrek/plugin-sdk/client` (client) or
  `@gettrek/plugin-sdk/server` (server), your own files, and npm packages, which are bundled in. The
  SDK and React come from Trek at run time (globals), never from your bundle. In `client.js`,
  `react-dom` fails, and so does a `node:` import; a bare built-in name (`events`, `buffer`) works
  only if a browser package of that name is installed. Native addons (`.node`) fail anywhere.
- `client.js` is JavaScript only: CSS and asset imports (`import './x.css'`, images, fonts) aren't
  supported. Style with inline styles or the host's components.
- Each bundle's top-level code runs once at build time, in a separate Node worker, to read its
  manifest: keep it to definitions (no work that needs the window or the server).
- Sizes: `manifest.json` at most 16 KB, `client.js` at most 1 MB, `server.js` at most 5 MB; a whole
  `.trekplugin` at most 36 MB, and a file installed from the app (Settings → Plugins) under 16 MB.
- `id`: lowercase letters, digits and `-`, starting with a letter, at most 32. Secret names are the id
  or `<id>-…`. Project setting keys are letters and digits, and every one is of the kind `"string"`.
- MCP tool names must not be any other tool's (core's or another plugin's): prefix them with your id
  (`example_feature_echo`). A tool is listed only in projects where the plugin is on.
- A handler answers whatever the project's enablement. Pass `projectId` in the params when it needs
  the project (`ctx.projectId`), as this example does.
- `contract` is the plugin contract the SDK was built for (the SDK's major version).
- A handler throws `pluginError(code, message)` (from `@gettrek/plugin-sdk/server`) for an error the
  client should see with its code (`BAD_REQUEST`, `NOT_FOUND`, …); anything else reaches it as
  `TOOL_ERROR`.

## Files

- `manifest.ts`: the manifest, shared by both halves and the build.
- `server/index.ts`: the handlers and the MCP tool.
- `client/index.tsx`: the chip and the settings page.
- `client/greet.ts`: the greet request (with the project id).
- `build.mjs`: the build (`buildExampleFeature({ outDir?, onWarning? })`).
- `tsconfig.json`: the compiler options for a copy of this folder (inside Trek's repository the
  root `tsconfig.json` type-checks it).
