// src/renderer/src/workflowLayout.ts
// The Workflows page's frame: which of its two modes shows, how wide the side panel may be, what the
// toolbar's status pill and Runs label say, and the layout the window remembers. Pure: the components
// (components/workflows/) hold the state.

export type WorkspaceMode = 'edit' | 'runs'

export const SIDE_PANEL_MIN = 240
/** What the canvas keeps beside the side panel */
export const CANVAS_MIN = 320
export const SIDE_PANEL_DEFAULT: Readonly<Record<WorkspaceMode, number>> = { edit: 320, runs: 420 }

/** The widest the side panel may be in a workspace `room` wide: what the canvas's own minimum leaves, never under the panel's */
export function sidePanelMax(room: number): number {
  return Math.max(SIDE_PANEL_MIN, Math.round(room) - CANVAS_MIN)
}

/** The side panel's width: the one wanted (stored or dragged), no narrower than its minimum, leaving the canvas its own */
export function sidePanelWidth(wanted: number, room: number, mode: WorkspaceMode): number {
  const most = sidePanelMax(room)
  const width = Number.isFinite(wanted) && wanted > 0 ? wanted : SIDE_PANEL_DEFAULT[mode]
  return Math.round(Math.max(SIDE_PANEL_MIN, Math.min(width, most)))
}

export interface StatusPill {
  kind: 'problems' | 'off' | 'warnings' | 'ready'
  /** On the pill */
  text: string
  /** At the top of its popover */
  line: string
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export function statusPill(errors: number, warnings: number, enabled: boolean): StatusPill {
  if (errors > 0) {
    return {
      kind: 'problems',
      text: `⚠ ${plural(errors, 'problem')}${warnings > 0 ? `, ${plural(warnings, 'warning')}` : ''}`,
      line: `It can’t run until ${errors === 1 ? 'it is' : 'they are'} fixed.`
    }
  }
  if (!enabled) return { kind: 'off', text: 'Off', line: 'It is off, so it can’t run.' }
  if (warnings > 0) return { kind: 'warnings', text: plural(warnings, 'warning'), line: 'It can run.' }
  return { kind: 'ready', text: 'Ready', line: 'It can run.' }
}

/**
 * The mode switch's Runs side: how many of this workflow's runs wait for an answer, else how many are paused (run handling:
 * a summary's `paused`, held or not), else how many are going
 */
export function runsLabel(active: readonly { status: string; paused?: boolean }[]): string {
  const paused = (r: { status: string; paused?: boolean }): boolean => r.paused === true && (r.status === 'running' || r.status === 'waiting')
  const waiting = active.filter((r) => r.status === 'waiting' && !paused(r)).length
  if (waiting > 0) return `Runs · ${waiting} waiting`
  const held = active.filter(paused).length
  if (held > 0) return `Runs · ${held} paused`
  const going = active.filter((r) => (r.status === 'running' || r.status === 'queued') && !paused(r)).length
  return going > 0 ? `Runs · ${going} running` : 'Runs'
}

export interface StoredLayout {
  listCollapsed: boolean
  panelCollapsed: boolean
  width: Record<WorkspaceMode, number>
}

export const LAYOUT_KEY = 'workflowLayout'
export const DEFAULT_LAYOUT: StoredLayout = { listCollapsed: false, panelCollapsed: false, width: { ...SIDE_PANEL_DEFAULT } }

const widthOr = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback)

/** The stored layout; anything missing or of the wrong type is its default */
export function parseLayout(raw: string | null): StoredLayout {
  let stored: unknown = null
  try {
    stored = raw === null ? null : JSON.parse(raw)
  } catch {
    stored = null
  }
  const o = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>
  const w = (typeof o.width === 'object' && o.width !== null ? o.width : {}) as Record<string, unknown>
  return {
    listCollapsed: o.listCollapsed === true,
    panelCollapsed: o.panelCollapsed === true,
    width: { edit: widthOr(w.edit, SIDE_PANEL_DEFAULT.edit), runs: widthOr(w.runs, SIDE_PANEL_DEFAULT.runs) }
  }
}
