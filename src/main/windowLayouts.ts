// userData/window-layouts.json: pins (and, from phase L2, layouts) per display setup.
// windowLayoutRules.ts has the format and every decision; this reads the displays and the file.
import { app, screen, type Display } from 'electron'
import { join } from 'node:path'
import { readJsonStore } from './jsonFile'
import { writeFileAtomic } from './secrets'
import { EMPTY_LAYOUTS, clearPin, parseWindowLayouts, pinWindowAt, pinnedBounds, type DisplayInfo, type WindowLayoutsFile } from './windowLayoutRules'
import type { ServerTarget, WindowBounds } from './windowRules'

/** As for open-windows.json: the smoke scripts must neither read nor overwrite the user's file. */
const DISABLED = !!process.env.TREK_NO_WINDOW_RESTORE

const filePath = (): string => join(app.getPath('userData'), 'window-layouts.json')

let current: WindowLayoutsFile = EMPTY_LAYOUTS
let writeChain: Promise<void> = Promise.resolve()

const isObject = (raw: unknown): boolean => !!raw && typeof raw === 'object' && !Array.isArray(raw)

/** Once at launch, before the windows are restored. A corrupt file is moved aside (readJsonStore). */
export async function loadWindowLayouts(): Promise<void> {
  if (DISABLED) return
  current = parseWindowLayouts((await readJsonStore(filePath(), isObject)) ?? null)
}

function save(next: WindowLayoutsFile): void {
  current = next
  if (DISABLED) return
  const text = JSON.stringify(next, null, 2)
  writeChain = writeChain
    .then(() => writeFileAtomic(filePath(), text))
    .catch((err) => console.error('[windowLayouts] could not save window-layouts.json', err))
}

function toInfo(d: Display, primaryId: number): DisplayInfo {
  return { id: d.id, label: d.label ?? '', bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor, primary: d.id === primaryId }
}

export function currentDisplays(): DisplayInfo[] {
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((d) => toInfo(d, primaryId))
}

/** Where a project's window in `slot` opens now, or null when it has no pin on this monitor setup. */
export function pinFor(target: ServerTarget, slot = 0): WindowBounds | null {
  return pinnedBounds(current, currentDisplays(), target, slot)
}

/** Pins a project's window in `slot` to its spot (snapped to the grid) and returns the snapped bounds. */
export function pinAt(target: ServerTarget, bounds: WindowBounds, slot = 0): WindowBounds {
  const displayId = screen.getDisplayMatching(bounds).id
  const result = pinWindowAt(current, currentDisplays(), target, bounds, displayId, new Date().toISOString(), slot)
  save(result.file)
  return result.bounds
}

export function unpin(target: ServerTarget, slot = 0): void {
  const next = clearPin(current, currentDisplays(), target, new Date().toISOString(), slot)
  if (next !== current) save(next)
}

/** At quit, after the windows have closed: a pin made just before quitting is on disk. */
export function flushWindowLayouts(): Promise<void> {
  return writeChain
}
