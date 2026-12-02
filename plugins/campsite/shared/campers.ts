// Which of the window's sessions are at camp: all but the automations' run tabs (they run unattended,
// on the Automations page, and the camp leaves them out). Pure.
import type { PluginSession } from '../../../src/shared/plugins/client.ts'

const cache = new WeakMap<readonly PluginSession[], readonly PluginSession[]>()

/** The sessions the camp shows: the same array for the same host list (useSyncExternalStore needs that), and the host's own when none is left out */
export function campers(sessions: readonly PluginSession[]): readonly PluginSession[] {
  const hit = cache.get(sessions)
  if (hit) return hit
  const kept = sessions.some((s) => s.automation) ? sessions.filter((s) => !s.automation) : sessions
  cache.set(sessions, kept)
  return kept
}
