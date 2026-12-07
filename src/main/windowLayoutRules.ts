// Window layouts (window-layouts.json): display setups, their screens, pins and saved layouts.
// No Electron: displays come in as DisplayInfo, and everything here is tested directly.
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, isSlot, isTargetId, sameTarget, type ServerTarget, type WindowBounds } from './windowRules.ts'

/** A rectangle as fractions (0–1) of a screen's work area. */
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Where a window goes: a screen of a setup, and a rectangle on it. */
export interface Spot {
  screen: string
  rect: Rect
}

export interface Grid {
  cols: number
  rows: number
}

export const DEFAULT_GRID: Grid = { cols: 6, rows: 4 }
export const MAX_GRID = 24
export const MAX_NAME_LENGTH = 200

/** A connected display, as main reads it from Electron's screen module. */
export interface DisplayInfo {
  id: number
  label: string
  bounds: WindowBounds
  workArea: WindowBounds
  scaleFactor: number
  primary: boolean
}

/** A screen of a setup, kept so the setup can be drawn and matched while it is not connected. */
export interface ScreenSnapshot {
  key: string
  label: string
  bounds: WindowBounds
  workArea: WindowBounds
  scaleFactor: number
  primary: boolean
  grid: Grid
}

export interface Placement {
  target: ServerTarget
  /** Which of the project's windows (0 first). Absent for 0. */
  slot?: number
  spot: Spot
}

export interface Layout {
  id: string
  name: string
  placements: Placement[]
  /** At most one per setup. */
  isDefault?: true
  /** Applied without asking when its setup connects (phase L3). */
  autoApply?: true
}

export interface DisplaySetup {
  fingerprint: string
  name: string
  screens: ScreenSnapshot[]
  /** Sticky spots: a pinned project always opens at its pin on this setup. */
  pins: Placement[]
  layouts: Layout[]
  /** ISO time the setup was last connected or edited. */
  lastSeen: string
}

export interface WindowLayoutsFile {
  version: 1
  setups: DisplaySetup[]
}

/** Shared and frozen: parse and ensureSetup build new files rather than editing this one. */
export const EMPTY_LAYOUTS = Object.freeze({ version: 1 as const, setups: Object.freeze([] as DisplaySetup[]) }) as unknown as WindowLayoutsFile

// ---- Parsing ---------------------------------------------------------------

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const shortString = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_NAME_LENGTH
/** Rounding slack for fractions that a grid produced (1/6 + 5/6). */
const EPS = 1e-9

function readBounds(v: unknown): WindowBounds | null {
  if (!isObj(v) || ![v.x, v.y, v.width, v.height].every(finite)) return null
  return { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number }
}

function readRect(v: unknown): Rect | null {
  if (!isObj(v) || ![v.x, v.y, v.w, v.h].every(finite)) return null
  const r = { x: v.x as number, y: v.y as number, w: v.w as number, h: v.h as number }
  if (r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0 || r.x + r.w > 1 + EPS || r.y + r.h > 1 + EPS) return null
  return r
}

function readGrid(v: unknown): Grid {
  const ok = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_GRID
  return isObj(v) && ok(v.cols) && ok(v.rows) ? { cols: v.cols, rows: v.rows } : { ...DEFAULT_GRID }
}

function readTarget(v: unknown): ServerTarget | null {
  if (!isObj(v) || v.kind !== 'server' || !isTargetId(v.serverEntryId) || !isTargetId(v.projectId)) return null
  return { kind: 'server', serverEntryId: v.serverEntryId, projectId: v.projectId }
}

function readSlot(v: unknown): number {
  return isSlot(v) ? v : 0
}

/** The placement is `target`'s window in `slot`. */
function isPin(p: Placement, target: ServerTarget, slot: number): boolean {
  return sameTarget(p.target, target) && (p.slot ?? 0) === slot
}

/** A placement as stored: slot 0 has no slot field. */
function placement(target: ServerTarget, slot: number, spot: Spot): Placement {
  return slot > 0 ? { target, slot, spot } : { target, spot }
}

function readPlacements(v: unknown): Placement[] {
  if (!Array.isArray(v)) return []
  const out: Placement[] = []
  for (const item of v) {
    if (!isObj(item) || !isObj(item.spot)) continue
    const target = readTarget(item.target)
    const rect = readRect(item.spot.rect)
    if (!target || !rect || !shortString(item.spot.screen)) continue
    const slot = readSlot(item.slot)
    if (out.some((p) => isPin(p, target, slot))) continue
    out.push(placement(target, slot, { screen: item.spot.screen, rect }))
  }
  return out
}

function readLayouts(v: unknown): Layout[] {
  if (!Array.isArray(v)) return []
  const out: Layout[] = []
  for (const item of v) {
    if (!isObj(item) || !shortString(item.id) || !shortString(item.name)) continue
    if (out.some((l) => l.id === item.id)) continue
    const layout: Layout = { id: item.id, name: item.name, placements: readPlacements(item.placements) }
    if (item.isDefault === true && !out.some((l) => l.isDefault)) layout.isDefault = true
    if (item.autoApply === true) layout.autoApply = true
    out.push(layout)
  }
  return out
}

function readScreens(v: unknown): ScreenSnapshot[] {
  if (!Array.isArray(v)) return []
  const out: ScreenSnapshot[] = []
  for (const item of v) {
    if (!isObj(item) || !shortString(item.key) || out.some((s) => s.key === item.key)) continue
    const bounds = readBounds(item.bounds)
    const workArea = readBounds(item.workArea)
    if (!bounds || !workArea || !finite(item.scaleFactor)) continue
    out.push({
      key: item.key,
      label: shortString(item.label) ? item.label : `Screen ${out.length + 1}`,
      bounds,
      workArea,
      scaleFactor: item.scaleFactor,
      primary: item.primary === true,
      grid: readGrid(item.grid)
    })
  }
  return out
}

/** Tolerates anything on disk: bad entries are dropped, a fingerprint appears once, one default layout per setup. */
export function parseWindowLayouts(raw: unknown): WindowLayoutsFile {
  if (!isObj(raw) || !Array.isArray(raw.setups)) return { version: 1, setups: [] }
  const setups: DisplaySetup[] = []
  for (const item of raw.setups) {
    if (!isObj(item) || typeof item.fingerprint !== 'string' || item.fingerprint === '') continue
    if (setups.some((s) => s.fingerprint === item.fingerprint)) continue
    const screens = readScreens(item.screens)
    if (screens.length === 0) continue
    setups.push({
      fingerprint: item.fingerprint,
      name: shortString(item.name) ? item.name : `${screens.length} screen${screens.length === 1 ? '' : 's'}`,
      screens,
      pins: readPlacements(item.pins),
      layouts: readLayouts(item.layouts),
      lastSeen: typeof item.lastSeen === 'string' ? item.lastSeen : ''
    })
  }
  return { version: 1, setups }
}

// ---- Setups ----------------------------------------------------------------

export function screenKey(d: DisplayInfo): string {
  return String(d.id)
}

/** Which screens are connected: each display's id, size, scale and place, sorted. */
export function fingerprint(displays: DisplayInfo[]): string {
  return displays
    .map((d) => `${d.id}:${d.bounds.width}x${d.bounds.height}@${d.scaleFactor}+${d.bounds.x},${d.bounds.y}`)
    .sort()
    .join('|')
}

export function defaultSetupName(displays: DisplayInfo[]): string {
  return `${displays.length} screen${displays.length === 1 ? '' : 's'}`
}

/** The displays as a setup keeps them. A screen seen before keeps its label and grid. */
export function snapshotScreens(displays: DisplayInfo[], previous: ScreenSnapshot[] = []): ScreenSnapshot[] {
  return displays.map((d, i) => {
    const prev = previous.find((s) => s.key === screenKey(d))
    return {
      key: screenKey(d),
      label: prev?.label ?? (d.label || `Screen ${i + 1}`),
      bounds: { ...d.bounds },
      workArea: { ...d.workArea },
      scaleFactor: d.scaleFactor,
      primary: d.primary,
      grid: prev ? { ...prev.grid } : { ...DEFAULT_GRID }
    }
  })
}

export interface SetupMatch {
  setup: DisplaySetup
  /** The setup is the one connected now (same fingerprint), not borrowed. */
  exact: boolean
  /** The setup's screen key → the connected display's key, for every screen that matched. */
  screenMap: Map<string, string>
}

function primaryBounds(list: { bounds: WindowBounds; primary: boolean }[]): WindowBounds | undefined {
  return (list.find((x) => x.primary) ?? list[0])?.bounds
}

/** A screen's size and its place relative to the primary screen. */
function shape(b: WindowBounds, primary: WindowBounds): string {
  return `${b.width}x${b.height}+${b.x - primary.x},${b.y - primary.y}`
}

/**
 * The setup for the connected displays: the one with their fingerprint, or else the closest one
 * (the most screens with the same size and place relative to the primary screen; ties go to the
 * setup seen last). Null when no screen of any setup matches.
 */
export function matchSetup(setups: DisplaySetup[], displays: DisplayInfo[]): SetupMatch | null {
  const fp = fingerprint(displays)
  const exact = setups.find((s) => s.fingerprint === fp)
  if (exact) return { setup: exact, exact: true, screenMap: new Map(exact.screens.map((s) => [s.key, s.key])) }
  const nowPrimary = primaryBounds(displays)
  if (!nowPrimary) return null
  let best: { setup: DisplaySetup; map: Map<string, string> } | null = null
  for (const setup of setups) {
    const thenPrimary = primaryBounds(setup.screens)
    if (!thenPrimary) continue
    const free = [...displays]
    const map = new Map<string, string>()
    for (const s of setup.screens) {
      const i = free.findIndex((d) => shape(d.bounds, nowPrimary) === shape(s.bounds, thenPrimary))
      if (i < 0) continue
      map.set(s.key, screenKey(free[i]))
      free.splice(i, 1)
    }
    if (map.size === 0) continue
    if (!best || map.size > best.map.size || (map.size === best.map.size && setup.lastSeen > best.setup.lastSeen)) best = { setup, map }
  }
  return best ? { setup: best.setup, exact: false, screenMap: best.map } : null
}

// ---- Spots -----------------------------------------------------------------

/** One axis of spotToBounds: at least `min` long (no longer than `total`), and inside the span. Both edges are rounded, so spans that abut stay abutting. */
function spanOf(start: number, total: number, from: number, size: number, min: number): { at: number; len: number } {
  const at = Math.round(start + from * total)
  const end = Math.round(start + (from + size) * total)
  const len = Math.min(total, Math.max(min, end - at))
  return { at: Math.max(start, Math.min(at, start + total - len)), len }
}

/** The bounds a rectangle of fractions takes in a work area: never under the window minimum, never outside it. */
export function spotToBounds(rect: Rect, workArea: WindowBounds): WindowBounds {
  const x = spanOf(workArea.x, workArea.width, rect.x, rect.w, MIN_WINDOW_WIDTH)
  const y = spanOf(workArea.y, workArea.height, rect.y, rect.h, MIN_WINDOW_HEIGHT)
  return { x: x.at, y: y.at, width: x.len, height: y.len }
}

/** One axis of boundsToSpot: the nearest grid lines, at least one cell and the window minimum apart, inside the screen. */
function snapAxis(start: number, total: number, cells: number, from: number, len: number, min: number): [number, number] {
  const line = (v: number): number => Math.max(0, Math.min(cells, Math.round(((v - start) / total) * cells)))
  const need = Math.min(cells, Math.max(1, Math.ceil((min * cells) / total)))
  let a = line(from)
  let b = line(from + len)
  if (b - a < need) {
    b = a + need
    if (b > cells) {
      a = cells - need
      b = cells
    }
  }
  return [a / cells, (b - a) / cells]
}

/** A window's bounds as a spot on a screen, snapped to the screen's grid. */
export function boundsToSpot(bounds: WindowBounds, screen: Pick<ScreenSnapshot, 'key' | 'workArea' | 'grid'>): Spot {
  const { workArea: wa, grid } = screen
  const [x, w] = snapAxis(wa.x, wa.width, grid.cols, bounds.x, bounds.width, MIN_WINDOW_WIDTH)
  const [y, h] = snapAxis(wa.y, wa.height, grid.rows, bounds.y, bounds.height, MIN_WINDOW_HEIGHT)
  return { screen: screen.key, rect: { x, y, w, h } }
}

// ---- Pins ------------------------------------------------------------------

function primaryKey(displays: DisplayInfo[]): string {
  return screenKey(displays.find((d) => d.primary) ?? displays[0])
}

function replaceSetup(file: WindowLayoutsFile, setup: DisplaySetup): WindowLayoutsFile {
  const others = file.setups.filter((s) => s.fingerprint !== setup.fingerprint)
  return { version: 1, setups: [...others, setup] }
}

/**
 * The file with the connected setup in it, and that setup. A setup seen before gets fresh screen
 * snapshots and lastSeen. A new one borrows the closest setup's pins and layouts, moved onto the
 * screens that match (the primary screen for the others).
 */
export function ensureSetup(file: WindowLayoutsFile, displays: DisplayInfo[], nowIso: string): { file: WindowLayoutsFile; setup: DisplaySetup | null } {
  if (displays.length === 0) return { file, setup: null }
  const match = matchSetup(file.setups, displays)
  if (match?.exact) {
    const setup: DisplaySetup = { ...match.setup, screens: snapshotScreens(displays, match.setup.screens), lastSeen: nowIso }
    return { file: replaceSetup(file, setup), setup }
  }
  const fallback = primaryKey(displays)
  const move = (p: Placement): Placement =>
    placement(p.target, p.slot ?? 0, { screen: match?.screenMap.get(p.spot.screen) ?? fallback, rect: { ...p.spot.rect } })
  const previous = match
    ? match.setup.screens.flatMap((s) => {
        const key = match.screenMap.get(s.key)
        return key ? [{ ...s, key }] : []
      })
    : []
  const setup: DisplaySetup = {
    fingerprint: fingerprint(displays),
    name: defaultSetupName(displays),
    screens: snapshotScreens(displays, previous),
    pins: match ? match.setup.pins.map(move) : [],
    layouts: match ? match.setup.layouts.map((l) => ({ ...l, placements: l.placements.map(move) })) : [],
    lastSeen: nowIso
  }
  return { file: replaceSetup(file, setup), setup }
}

/**
 * Where a pinned project window (in `slot`, 0 its first) opens on the connected displays, or null when it has no pin. The
 * connected setup's own pins count when it has been seen before; otherwise the closest setup's.
 * A pin whose screen has no match opens on the primary screen.
 */
export function pinnedBounds(file: WindowLayoutsFile, displays: DisplayInfo[], target: ServerTarget, slot = 0): WindowBounds | null {
  if (displays.length === 0) return null
  const match = matchSetup(file.setups, displays)
  const pin = match?.setup.pins.find((p) => isPin(p, target, slot))
  if (!match || !pin) return null
  const key = match.screenMap.get(pin.spot.screen) ?? primaryKey(displays)
  const display = displays.find((d) => screenKey(d) === key) ?? displays[0]
  return spotToBounds(pin.spot.rect, display.workArea)
}

/**
 * Pins a project's window (in `slot`, 0 its first) to where it is: its bounds snapped to the grid of the display it is on
 * (`displayId`). Returns the file and the bounds the window should take.
 */
export function pinWindowAt(
  file: WindowLayoutsFile,
  displays: DisplayInfo[],
  target: ServerTarget,
  bounds: WindowBounds,
  displayId: number,
  nowIso: string,
  slot = 0
): { file: WindowLayoutsFile; bounds: WindowBounds } {
  const ensured = ensureSetup(file, displays, nowIso)
  if (!ensured.setup) return { file, bounds }
  const shot = ensured.setup.screens.find((s) => s.key === String(displayId)) ?? ensured.setup.screens.find((s) => s.primary) ?? ensured.setup.screens[0]
  const spot = boundsToSpot(bounds, shot)
  // A first window's pin goes first: an older Trek reads only a project's first pin.
  const others = ensured.setup.pins.filter((p) => !isPin(p, target, slot))
  const pin = placement(target, slot, spot)
  const setup: DisplaySetup = { ...ensured.setup, pins: slot === 0 ? [pin, ...others] : [...others, pin] }
  return { file: replaceSetup(ensured.file, setup), bounds: spotToBounds(spot.rect, shot.workArea) }
}

/** Unpins a project's window (in `slot`) on the connected setup. The file is returned as it was when the project had no pin. */
export function clearPin(file: WindowLayoutsFile, displays: DisplayInfo[], target: ServerTarget, nowIso: string, slot = 0): WindowLayoutsFile {
  if (pinnedBounds(file, displays, target, slot) === null) return file
  const ensured = ensureSetup(file, displays, nowIso)
  if (!ensured.setup) return file
  const setup: DisplaySetup = { ...ensured.setup, pins: ensured.setup.pins.filter((p) => !isPin(p, target, slot)) }
  return replaceSetup(ensured.file, setup)
}
