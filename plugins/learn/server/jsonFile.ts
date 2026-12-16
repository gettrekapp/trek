// The learn plugin's JSON files: read once when the plugin starts; a file that can't be read is set aside as
// <file>.bad-<time> and the store starts empty. Written whole after each change (temp file + rename), owner-only.
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { writeFileAtomic } from '../../../src/shared/plugins/server.ts'

/** `parse` checks the file's JSON and fills defaults; throwing sets the file aside. `what` names it in the warning. */
export function readJsonStore<T>(file: string, what: string, parse: (raw: unknown) => T, empty: () => T, warn: (m: string) => void): T {
  if (!existsSync(file)) return empty()
  try {
    return parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (err) {
    const aside = `${file}.bad-${Date.now()}`
    let where: string
    try {
      renameSync(file, aside)
      where = `kept as ${aside}`
    } catch (renameErr) {
      // left in place; the next write replaces it
      where = `could not set aside (${(renameErr as Error).message})`
    }
    warn(`[learn] ${what} file unreadable (${(err as Error).message}); ${where}, starting empty`)
    return empty()
  }
}

export function writeJsonStore(file: string, data: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, 0o600)
}
