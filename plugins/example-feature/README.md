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

This example has a worktree chip (`worktreeChip` slot) showing the project's greeting, a settings
page (`settings` slot) to edit it and the secret, the handlers `example-feature.greet` and
`example-feature.setSecret`, and the MCP tool `example_feature_echo`.

## Build

```sh
npm run build:example-feature   # → plugins/example-feature/dist/ (gitignored)
```

Outside Trek's repository: `import { buildFeaturePlugin } from '@gettrek/plugin-sdk/build'`, as
`build.mjs` does. It checks the manifest with trek-server's own checker and writes `manifest.json`,
`client.js`, `server.js` and `<id>.trekplugin`.

## Install

- `trek-server plugin add <folder|file.trekplugin|https URL>` (`--local` for the Trek app's own
  server), or
- Settings → Plugins → Install a plugin, with a URL or a `.trekplugin` file.

A feature is **off in every project** until it is turned on there (Settings → Plugins). Each window
asks to **Allow** a plugin's `client.js` before it runs it.

## Develop

`trek-server plugin link <folder>` installs the folder in place; the server reloads the plugin when its
files change. Rebuild into that folder (`outDir`) as you edit. **Each change to `client.js` changes its
hash, so the app asks to Allow it again.**

## Rules

- **The server half runs inside trek-server's process, with the server's full access** (files,
  programs, network). Installing it on a server is the trust decision; there is no sandbox.
- Import only `react`, `react/jsx-runtime`, `@gettrek/plugin-sdk/client` (client) or
  `@gettrek/plugin-sdk/server` (server), your own files, and npm packages, which are bundled in. The
  SDK and React come from Trek at run time (globals), never from your bundle. `react-dom` and Node's
  built-ins fail in `client.js`; native addons (`.node`) fail anywhere.
- Sizes: `client.js` at most 1 MB, `server.js` at most 5 MB.
- `id`: lowercase letters, digits and `-`, starting with a letter, at most 32. Secret names are the id
  or `<id>-…`. Project setting keys are letters and digits, and every one is of the kind `"string"`.
- MCP tool names must not be any other tool's (core's or another plugin's): prefix them with your id
  (`example_feature_echo`). A tool is listed only in projects where the plugin is on.
- A handler answers whatever the project's enablement. Pass `projectId` in the params when it needs
  the project (`ctx.projectId`), as this example does.
- `contract` is the plugin contract the SDK was built for (the SDK's major version).
- A server half needs `@types/node` in your project to type-check (the contract names Node types).

## Files

- `manifest.ts`: the manifest, shared by both halves and the build.
- `server/index.ts`: the handlers and the MCP tool.
- `client/index.tsx`: the chip and the settings page.
- `build.mjs`: the build (`buildExampleFeature({ manifest?, outDir?, onWarning? })`).
