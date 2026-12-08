// src/renderer/src/workflowBoard.ts
// The canvas's board: sticky notes and labeled frames (PROTOCOL.md, "Notes and frames"). Pure, like
// workflowGraph.ts: the canvas turns gestures into these and the canvas session keeps the result. In React
// Flow, steps keep their own ids and board items are `note:<id>` / `frame:<id>` (a step id can't hold ':').
// A frame's members are found by position when it is dragged; nothing about them is stored.
import type { BoardColor, BoardSize, WorkflowFrame, WorkflowNote } from '../../shared/model/workflows.ts'
import { BOARD_MAX_SIZE, BOARD_MIN_SIZE, MAX_FRAME_LABEL, MAX_NOTE_TEXT, MAX_WORKFLOW_FRAMES, MAX_WORKFLOW_NOTES } from '../../shared/model/workflows.ts'
import type { Graph, Spot } from './workflowGraph.ts'

export const NOTE_SIZE: BoardSize = { w: 200, h: 120 }
export const FRAME_SIZE: BoardSize = { w: 480, h: 300 }
/** Space between a wrapped selection and its frame's sides */
export const FRAME_PAD = 24
/** Extra space above a wrapped selection for the frame's label */
export const FRAME_HEAD = 32
/** A step card's size when React Flow hasn't measured it */
export const DEFAULT_STEP_SIZE: BoardSize = { w: 220, h: 80 }

export type BoardKind = 'note' | 'frame'
export const noteFlowId = (id: string): string => `note:${id}`
export const frameFlowId = (id: string): string => `frame:${id}`

/** A board item's kind and id from its React Flow id; null for a step */
export function boardIdOf(flowId: string): { kind: BoardKind; id: string } | null {
  if (flowId.startsWith('note:')) return { kind: 'note', id: flowId.slice(5) }
  if (flowId.startsWith('frame:')) return { kind: 'frame', id: flowId.slice(6) }
  return null
}

const round = (p: Spot): Spot => ({ x: Math.round(p.x), y: Math.round(p.y) })
const clampSide = (v: number): number => Math.min(BOARD_MAX_SIZE, Math.max(BOARD_MIN_SIZE, Math.round(v)))

/** The first `<prefix><k>` (k from 1) no note or frame has */
export function newBoardId(graph: Graph, prefix: 'n' | 'f'): string {
  const taken = new Set([...graph.notes, ...graph.frames].map((b) => b.id))
  for (let k = 1; ; k++) if (!taken.has(`${prefix}${k}`)) return `${prefix}${k}`
}

interface Box { x: number; y: number; w: number; h: number }

/** How far a new note moves down each time it would overlap another note */
export const NOTE_NUDGE = 24

const overlaps = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** `topLeft`, or below it in NOTE_NUDGE steps, where a note of `size` overlaps no other note's box */
export function freeNoteSpot(graph: Graph, topLeft: Spot, size: BoardSize = NOTE_SIZE): Spot {
  let p = round(topLeft)
  while (graph.notes.some((n) => overlaps({ ...p, ...size }, { ...n.position, ...n.size }))) p = { x: p.x, y: p.y + NOTE_NUDGE }
  return p
}

/** A new empty yellow note centred on `at`, nudged down off other notes (freeNoteSpot); null at the limit */
export function addNote(graph: Graph, at: Spot): { graph: Graph; id: string } | null {
  if (graph.notes.length >= MAX_WORKFLOW_NOTES) return null
  const id = newBoardId(graph, 'n')
  const c = round(at)
  const position = freeNoteSpot(graph, { x: c.x - NOTE_SIZE.w / 2, y: c.y - NOTE_SIZE.h / 2 })
  const note: WorkflowNote = { id, position, size: { ...NOTE_SIZE }, text: '', color: 'yellow' }
  return { graph: { ...graph, notes: [...graph.notes, note] }, id }
}

/** The box around two or more steps, with padding and room for a label; null for fewer */
export function frameAround(graph: Graph, stepIds: readonly string[], sizes: ReadonlyMap<string, BoardSize>): { position: Spot; size: BoardSize } | null {
  const picked = graph.nodes.filter((n) => stepIds.includes(n.id))
  if (picked.length < 2) return null
  const boxes = picked.map((n) => ({ ...n.position, ...(sizes.get(n.id) ?? DEFAULT_STEP_SIZE) }))
  const left = Math.min(...boxes.map((b) => b.x))
  const top = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.w))
  const bottom = Math.max(...boxes.map((b) => b.y + b.h))
  return {
    position: round({ x: left - FRAME_PAD, y: top - FRAME_PAD - FRAME_HEAD }),
    size: { w: clampSide(right - left + 2 * FRAME_PAD), h: clampSide(bottom - top + 2 * FRAME_PAD + FRAME_HEAD) }
  }
}

/** A new grey frame around the selected steps (two or more), else FRAME_SIZE centred on `at`; null at the limit */
export function addFrame(graph: Graph, at: Spot, selectedSteps: readonly string[], sizes: ReadonlyMap<string, BoardSize>): { graph: Graph; id: string } | null {
  if (graph.frames.length >= MAX_WORKFLOW_FRAMES) return null
  const id = newBoardId(graph, 'f')
  const c = round(at)
  const box = frameAround(graph, selectedSteps, sizes) ?? { position: { x: c.x - FRAME_SIZE.w / 2, y: c.y - FRAME_SIZE.h / 2 }, size: { ...FRAME_SIZE } }
  const frame: WorkflowFrame = { id, ...box, label: '', color: 'grey' }
  return { graph: { ...graph, frames: [...graph.frames, frame] }, id }
}

const inside = (a: Box, b: Box): boolean => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h

/** The flow ids of what lies fully inside frame `frameId`: steps, notes and other frames (never itself) */
export function frameMembers(graph: Graph, frameId: string, sizes: ReadonlyMap<string, BoardSize>): string[] {
  const f = graph.frames.find((x) => x.id === frameId)
  if (!f) return []
  const box: Box = { ...f.position, ...f.size }
  return [
    ...graph.nodes.filter((n) => inside({ ...n.position, ...(sizes.get(n.id) ?? DEFAULT_STEP_SIZE) }, box)).map((n) => n.id),
    ...graph.notes.filter((n) => inside({ ...n.position, ...n.size }, box)).map((n) => noteFlowId(n.id)),
    ...graph.frames.filter((x) => x.id !== frameId && inside({ ...x.position, ...x.size }, box)).map((x) => frameFlowId(x.id))
  ]
}

/** Steps, notes and frames moved to new top-lefts, keyed by flow id; untouched items keep their objects */
export function moveCanvasItems(graph: Graph, positions: ReadonlyMap<string, Spot>): Graph {
  const at = (flowId: string): Spot | undefined => {
    const p = positions.get(flowId)
    return p && round(p)
  }
  return {
    ...graph,
    nodes: graph.nodes.map((n) => { const p = at(n.id); return p ? { ...n, position: p } : n }),
    notes: graph.notes.map((n) => { const p = at(noteFlowId(n.id)); return p ? { ...n, position: p } : n }),
    frames: graph.frames.map((f) => { const p = at(frameFlowId(f.id)); return p ? { ...f, position: p } : f })
  }
}

const mapBoard = (graph: Graph, flowId: string, fn: <T extends WorkflowNote | WorkflowFrame>(item: T) => T): Graph => {
  const b = boardIdOf(flowId)
  if (!b) return graph
  return b.kind === 'note'
    ? { ...graph, notes: graph.notes.map((n) => (n.id === b.id ? fn(n) : n)) }
    : { ...graph, frames: graph.frames.map((f) => (f.id === b.id ? fn(f) : f)) }
}

/** A board item's new box (from the resizer), sides clamped to 80–4000 */
export function resizeBoardItem(graph: Graph, flowId: string, box: Box): Graph {
  return mapBoard(graph, flowId, (item) => ({ ...item, position: round(box), size: { w: clampSide(box.w), h: clampSide(box.h) } }))
}

export function setBoardColor(graph: Graph, flowId: string, color: BoardColor): Graph {
  return mapBoard(graph, flowId, (item) => ({ ...item, color }))
}

export function setNoteText(graph: Graph, noteId: string, text: string): Graph {
  return { ...graph, notes: graph.notes.map((n) => (n.id === noteId ? { ...n, text: text.slice(0, MAX_NOTE_TEXT) } : n)) }
}

export function setFrameLabel(graph: Graph, frameId: string, label: string): Graph {
  return { ...graph, frames: graph.frames.map((f) => (f.id === frameId ? { ...f, label: label.slice(0, MAX_FRAME_LABEL) } : f)) }
}

/** Without the named board items (flow ids); step ids in the list are ignored */
export function removeBoardItems(graph: Graph, flowIds: readonly string[]): Graph {
  const notes = new Set<string>()
  const frames = new Set<string>()
  for (const f of flowIds) {
    const b = boardIdOf(f)
    if (b?.kind === 'note') notes.add(b.id)
    else if (b?.kind === 'frame') frames.add(b.id)
  }
  if (notes.size === 0 && frames.size === 0) return graph
  return { ...graph, notes: graph.notes.filter((n) => !notes.has(n.id)), frames: graph.frames.filter((f) => !frames.has(f.id)) }
}
