// Where trek-sim is: TREK_SIM_PATH (tests, dev; an absolute path), else next to the server's install (S1b packages it
// there), else the dev build in native/trek-sim/.build/release, else a bare `trek-sim` on PATH.
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'

// The sources run as ES modules (node --test, tsx): import.meta.url is the file. In the server's CommonJS bundle
// esbuild leaves it undefined and `__dirname` is the bundle's folder (tsc, compiling for CommonJS, objects to
// import.meta: TS1470, hence the ignore).
// @ts-ignore TS1470
const metaUrl: unknown = import.meta.url
const candidatesHere = (): string[] =>
  typeof metaUrl === 'string'
    ? [
        resolve(dirname(fileURLToPath(metaUrl)), '../../../bin/trek-sim'),
        resolve(dirname(fileURLToPath(metaUrl)), '../../../native/trek-sim/.build/release/trek-sim') // dev
      ]
    : [
        resolve(__dirname, 'bin/trek-sim'), // packaged (S1b settles where)
        resolve(__dirname, '../bin/trek-sim'),
        resolve(__dirname, '../../native/trek-sim/.build/release/trek-sim') // dev: the app runs out/server/trek-server.cjs
      ]

/** `candidates` is for tests. A TREK_SIM_PATH that isn't absolute fails closed: '' is no command, so spawn refuses it. */
export function resolveHelperCommand(host: Pick<ServerPluginHost, 'testCommand'>, candidates: readonly string[] = candidatesHere()): string {
  const fromEnv = host.testCommand('TREK_SIM_PATH', '')
  if (fromEnv === null) return ''
  if (fromEnv) return fromEnv
  return candidates.find((c) => existsSync(c)) ?? 'trek-sim'
}
