// Generates @gettrek/plugin-sdk's dist/ from Trek's plugin contract (installable feature plugins
// 0c): declarations (tsc's, relative .ts specifiers rewritten to .js, all inside dist/), the runtime
// shims that read the window's and the server's globals, contract.json (their names) and check.js
// (trek-server's own package checker, bundled, so build.mjs refuses what the server would refuse).
// Run inside Trek's repository: npm run build:plugin-sdk → packages/plugin-sdk/dist
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sdk = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(sdk, '../..')

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else yield path
  }
}

/**
 * A relative specifier as a NodeNext consumer needs it: `.js`, naming an emitted declaration. Trek's
 * sources write `./x.ts` or, in places, `./x` (bundler resolution); both become `./x.js` (or
 * `./x/index.js`). One that names no emitted declaration fails the build.
 */
function jsSpecifier(file, spec) {
  const bare = spec.replace(/\.(tsx?|js)$/, '')
  if (existsSync(resolve(dirname(file), `${bare}.d.ts`))) return `${bare}.js`
  if (existsSync(resolve(dirname(file), bare, 'index.d.ts'))) return `${bare}/index.js`
  throw new Error(`${file}: no declaration for ${spec}`)
}

const names = (mod) => Object.keys(mod).filter((n) => typeof mod[n] !== 'undefined').sort()

/**
 * `export const <name> = provided.<name>` for each name: an ES module of the contract Trek provides
 * on `global`. Imported anywhere else (no global), it throws a message that says so.
 */
const shim = (entry, global, list) =>
  [
    `// Provided at run time by Trek (globalThis.${global}); a plugin's bundle maps its imports here.`,
    `const provided = globalThis.${global.replace('.', '?.')} ?? (() => { throw new Error(${JSON.stringify(shimError(entry))}) })()`,
    ...list.map((n) => `export const ${n} = provided.${n}`)
  ].join('\n') + '\n'

/** What a shim throws outside Trek. */
export const shimError = (entry) => `@gettrek/plugin-sdk/${entry} is provided by Trek at run time: import it only from a plugin bundle Trek loads`

export async function buildSdk({ outDir = join(sdk, 'dist') } = {}) {
  rmSync(outDir, { recursive: true, force: true })
  const types = join(outDir, 'types')
  try {
    execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', join(sdk, 'tsconfig.sdk.json'), '--outDir', types], { stdio: 'pipe' })
  } catch (err) {
    throw new Error(`tsc failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`)
  }
  for (const file of files(types)) {
    if (!file.endsWith('.d.ts')) continue
    const text = readFileSync(file, 'utf8')
    const fixed = text.replace(/(from\s+['"]|import\(\s*['"])(\.{1,2}\/[^'"]+)(['"])/g, (_, head, spec, tail) => head + jsSpecifier(file, spec) + tail)
    if (fixed !== text) writeFileSync(file, fixed)
  }
  const client = await import(pathToFileURL(join(repo, 'src/shared/plugins/client.ts')).href)
  const server = await import(pathToFileURL(join(repo, 'src/shared/plugins/server.ts')).href)
  const contract = { client: names(client), server: names(server) }
  mkdirSync(join(outDir, 'runtime'), { recursive: true })
  writeFileSync(join(outDir, 'runtime/client.js'), shim('client', '__trekPlugin.client', contract.client))
  writeFileSync(join(outDir, 'runtime/server.js'), shim('server', '__trekServerPlugin', contract.server))
  writeFileSync(join(outDir, 'contract.json'), JSON.stringify(contract, null, 2) + '\n')
  // The checker trek-server runs on an installed package (src/shared/plugins/manifest.ts), as one
  // dependency-free ES module; absWorkingDir keeps its bytes the same wherever this runs.
  await build({
    stdin: { contents: "export { checkPluginPackage, PLUGIN_CONTRACT_VERSION } from './src/shared/plugins/manifest.ts'", resolveDir: repo, loader: 'js', sourcefile: 'check.js' },
    absWorkingDir: repo,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: join(outDir, 'check.js'),
    logLevel: 'silent'
  })
  return contract
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildSdk()
