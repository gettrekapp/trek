// Builds the example feature plugin with the SDK's build helper.
// Run: npm run build:example-feature → plugins/example-feature/dist/ (manifest.json, client.js,
// server.js, example-feature.trekplugin). Outside Trek's repository, import the helper as
// '@gettrek/plugin-sdk/build' instead. The same sources and tsconfig.json give the same bytes on
// any machine (esbuild reads jsx and the like from the nearest tsconfig.json).
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildFeaturePlugin } from '../../packages/plugin-sdk/build.mjs'
import { manifest } from './manifest.ts'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The package ({ manifest, client, server }); written to `outDir` when given. The manifest is
 * manifest.ts, the module both halves import: a release changes its version there.
 */
export const buildExampleFeature = (options = {}) =>
  buildFeaturePlugin({
    manifest,
    client: join(here, 'client/index.tsx'),
    server: join(here, 'server/index.ts'),
    outDir: options.outDir,
    onWarning: options.onWarning
  })

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outDir = join(here, 'dist')
  await buildExampleFeature({ outDir })
  console.log(`Built ${join(outDir, `${manifest.id}.trekplugin`)}`)
}
