// Window layouts (window-layouts.json): display setups, their screens, pins and saved layouts.
// No Electron: displays come in as DisplayInfo, and everything here is tested directly.
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, isTargetId, sameTarget, type ServerTarget, type WindowBounds } from './windowRules.ts'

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

export const EMPTY_LAYOUTS: WindowLayoutsFile = { version: 1, setups: [] }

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

function readPlacements(v: unknown): Placement[] {
  if (!Array.isArray(v)) return []
  const out: Placement[] = []
  for (const item of v) {
    if (!isObj(item) || !isObj(item.spot)) continue
    const target = readTarget(item.target)
    const rect = readRect(item.spot.rect)
    if (!target || !rect || !shortString(item.spot.screen)) continue
    if (out.some((p) => sameTarget(p.target, target))) continue
    out.push({ target, spot: { screen: item.spot.screen, rect } })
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
