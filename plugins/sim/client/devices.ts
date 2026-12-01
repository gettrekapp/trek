// Settings → Simulator's device list and the setting it writes (iOS Simulator S1b-1). Pure.
import type { ClientPluginHost } from '../../../src/shared/plugins/client.ts'
import type { PluginSettingValues } from '../../../src/shared/plugins/manifest.ts'
import type { SimDevice } from './api.ts'

export interface RuntimeGroup {
  runtime: string
  devices: SimDevice[]
}

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

/** "iOS 27.2" → platform "iOS", version "27.2"; a runtime without a version is all platform */
function splitRuntime(runtime: string): { platform: string; version: string } {
  const m = /^(.*?)\s*(\d+(?:\.\d+)*)$/.exec(runtime)
  return m ? { platform: m[1], version: m[2] } : { platform: runtime, version: '' }
}

function byRuntime(a: string, b: string): number {
  if (a === OTHER || b === OTHER) return a === b ? 0 : a === OTHER ? 1 : -1
  const x = splitRuntime(a)
  const y = splitRuntime(b)
  return byName(x.platform, y.platform) || byName(y.version, x.version)
}

const OTHER = 'Other'

/**
 * The devices grouped by runtime: by platform (iOS before watchOS), newest version first ("iOS 27.2" before
 * "iOS 26.1"), a device without a runtime under "Other" at the end; each group's devices by name.
 */
export function devicesByRuntime(devices: readonly SimDevice[]): RuntimeGroup[] {
  const groups = new Map<string, SimDevice[]>()
  for (const d of devices) {
    const runtime = d.runtime || OTHER
    const list = groups.get(runtime)
    if (list) list.push(d)
    else groups.set(runtime, [d])
  }
  return [...groups]
    .sort(([a], [b]) => byRuntime(a, b))
    .map(([runtime, list]) => ({ runtime, devices: [...list].sort((x, y) => byName(x.name, y.name) || byName(x.udid, y.udid)) }))
}

/** The repository's sim settings with `projectDevice` set to `udid`, or removed for null (None); its other keys kept. */
export function withProjectDevice(settings: Readonly<PluginSettingValues>, udid: string | null): PluginSettingValues {
  const { projectDevice: _old, ...rest } = settings
  return udid ? { ...rest, projectDevice: udid } : rest
}

/** The repository's chosen device's UDID, or null */
export function projectDeviceOf(settings: Readonly<PluginSettingValues>): string | null {
  const udid = settings.projectDevice
  return typeof udid === 'string' && udid !== '' ? udid : null
}

/**
 * Calls `listener` when the repository's chosen device changes (Settings → Simulator; neither onChanged nor an
 * event says so). Returns the unsubscribe.
 */
export function onRepoDeviceChange(host: Pick<ClientPluginHost, 'repos' | 'onReposChanged'>, repoId: string, listener: () => void): () => void {
  const current = (): string | null => {
    const repo = host.repos().find((r) => r.id === repoId)
    return repo ? projectDeviceOf(repo.settings) : null
  }
  let last = current()
  return host.onReposChanged(() => {
    const next = current()
    if (next === last) return
    last = next
    listener()
  })
}

const STATE_LABELS: Record<string, string> = {
  shutdown: 'Shut down',
  booting: 'Booting',
  booted: 'Booted',
  shuttingDown: 'Shutting down'
}

/** A device state as the UI shows it ("Booted"); an unknown one as itself */
export function deviceStateLabel(state: string): string {
  return STATE_LABELS[state] ?? (state === 'unknown' || !state ? 'Unknown' : state)
}

/** The column's note for a worktree on the repository's shared simulator ("Shared with 2 worktrees") */
export function sharedLabel(n: number): string {
  return `Shared with ${n} worktree${n === 1 ? '' : 's'}`
}

/** The devices Settings → Simulator offers: Trek's own devices left out, except the one already chosen */
export function pickableDevices(devices: readonly SimDevice[], chosen: string | null): SimDevice[] {
  return devices.filter((d) => !d.owned || d.udid === chosen)
}

export const BOOT_LIMIT_MIN = 1
export const BOOT_LIMIT_MAX = 10

/** The typed "Own simulators booted at once": a whole number 1 to 10, or null */
export function parseBootLimit(text: string): number | null {
  const t = text.trim()
  if (!/^\d+$/.test(t)) return null
  const n = Number(t)
  return n >= BOOT_LIMIT_MIN && n <= BOOT_LIMIT_MAX ? n : null
}
