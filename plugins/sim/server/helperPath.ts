// Where trek-sim is: TREK_SIM_PATH (tests, dev; an absolute path), else next to the server's install (S1b packages it
// there), else the dev builds in native/trek-sim/.build (release, then the universal one), else a bare `trek-sim` on PATH.
import { existsSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'

// The sources run as ES modules (node --test, tsx): import.meta.url is the file. In the server's CommonJS bundle
// esbuild leaves it undefined and `__dirname` is the bundle's folder (tsc, compiling for CommonJS, objects to
// import.meta: TS1470, hence the ignore).
// @ts-ignore TS1470
const metaUrl: unknown = import.meta.url

const DEV_BUILDS = ['.build/release/trek-sim', '.build/apple/Products/Release/trek-sim'] // sim:build, sim:build:universal
// spawn can't execute a file inside an asar archive (`app.asar.unpacked` is a different segment and is fine).
const insideAsar = (p: string): boolean => p.split(sep).includes('app.asar')

/**
 * The places trek-sim may be, best first. `dir` is the CommonJS bundle's folder; `esmRoot` is the repo root when run from
 * source (then `dir` is unused). In Trek.app the bundle is Contents/Resources/app.asar/out/server and the helper sits
 * outside the archive at Contents/Resources/bin; a server tarball has bin/ next to trek-server.cjs.
 */
export function helperCandidates({ dir, esmRoot }: { dir: string; esmRoot?: string }): string[] {
  const list = esmRoot
    ? [resolve(esmRoot, 'bin/trek-sim'), ...DEV_BUILDS.map((d) => resolve(esmRoot, 'native/trek-sim', d))]
    : [
        ...(dir.split(sep).includes('app.asar') ? [resolve(dir, '../../../bin/trek-sim')] : []), // Trek.app
        resolve(dir, 'bin/trek-sim'), // server tarball
        resolve(dir, '../bin/trek-sim'),
        ...DEV_BUILDS.map((d) => resolve(dir, '../../native/trek-sim', d)) // dev: the app runs out/server/trek-server.cjs
      ]
  return list.filter((c) => !insideAsar(c))
}

// The sources run as ES modules (node --test, tsx): import.meta.url is the file. In the server's CommonJS bundle
// esbuild leaves it undefined and `__dirname` is the bundle's folder.
const candidatesHere = (): string[] =>
  typeof metaUrl === 'string'
    ? helperCandidates({ dir: '', esmRoot: resolve(dirname(fileURLToPath(metaUrl)), '../../..') })
    : helperCandidates({ dir: __dirname })

/** `candidates` is for tests. A TREK_SIM_PATH that isn't absolute fails closed: '' is no command, so spawn refuses it. */
export function resolveHelperCommand(host: Pick<ServerPluginHost, 'testCommand'>, candidates: readonly string[] = candidatesHere()): string {
  const fromEnv = host.testCommand('TREK_SIM_PATH', '')
  if (fromEnv === null) return ''
  if (fromEnv) return fromEnv
  return candidates.find((c) => existsSync(c)) ?? 'trek-sim'
}
