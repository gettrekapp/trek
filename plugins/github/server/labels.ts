// The GitHub plugin's server label (server labels L): `gh:<version>` when gh runs on the server's machine.
// Lives here, not in core detection, so core stays neutral to PR providers.
import type { GhRunner } from './gh.ts'

/** `['gh', 'gh:2.63.0']` from `gh --version`'s output (noise lines before it are fine); `gh` when it ran but gave no version. */
export function parseGhLabels(out: string): string[] {
  const v = /gh version\s+([\d.]+)/.exec(out)?.[1]?.toLowerCase()
  return v ? ['gh', `gh:${v}`] : ['gh']
}

/** [] when gh can't run (missing, timed out, failing). */
export async function ghLabels(run: GhRunner): Promise<string[]> {
  try {
    return parseGhLabels(await run(['--version']))
  } catch {
    return []
  }
}
