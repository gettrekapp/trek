// The editor's React Flow: the session's graph as cards and connections. Drags, connections and
// deletions become graph edits (workflowGraph.ts) handed to `onChange`. React Flow 13: its node and
// edge lists apply their own changesets (useNodesState / useEdgesState); the graph changes only
// through settled moves (a drag's end, an arrow key: position changes with `dragging: false`),
// connect and delete, and the lists follow the graph.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Background, Controls, MiniMap, Panel, ReactFlow, useEdgesState, useNodesState, useReactFlow } from '@xyflow/react'
import type { Connection, Edge, NodeChangeset, OnSelectionChangeParams } from '@xyflow/react'
import type { BoardSize, WorkflowProblem, WorkflowRefs } from '../../../shared/model/workflows'
import { boardFlowNodes, flowEdges, flowNodes } from '../workflowFlow'
import type { RunMarks } from '../workflowFlow'
import type { Graph, Spot } from '../workflowGraph'
import { connect, connectBlocked, removeElements } from '../workflowGraph'
import { DEFAULT_STEP_SIZE, addFrame, addNote, boardIdOf, frameFlowId, frameMembers, moveCanvasItems, noteFlowId, removeBoardItems } from '../workflowBoard'
import { STEP_NODE_TYPES } from './WorkflowNodeCard'
import type { StepNode } from './WorkflowNodeCard'
import { BOARD_NODE_TYPES, BoardContext } from './workflows/BoardCards'
import type { BoardActions, FrameNode, NoteNode } from './workflows/BoardCards'

/** The palette's drag data type */
export const STEP_DRAG_TYPE = 'application/x-trek-workflow-step'

/** A card's size, for centring on one */
export const CARD_WIDTH = 220
export const CARD_MID_Y = 40

/** A module constant: React Flow re-subscribes its key listener whenever this changes */
const DELETE_KEYS = ['Backspace', 'Delete']

const samePosition = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => a.x === b.x && a.y === b.y
const sameData = (a: StepNode['data'], b: StepNode['data']): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Steps, and on the edit canvas the board's notes and frames (workflowBoard.ts) */
type CanvasNode = StepNode | NoteNode | FrameNode
const NODE_TYPES = { ...STEP_NODE_TYPES, ...BOARD_NODE_TYPES }
const isStep = (n: CanvasNode): n is StepNode => n.type === 'step'

/** A request to select a step and bring it into view: a new `seq` each time, so asking again works */
export interface StepFocus {
  id: string
  seq: number
}

interface Props {
  graph: Graph
  problems: readonly WorkflowProblem[]
  readOnly: boolean
  /** The page is shown: Backspace/Delete delete only then (React Flow listens on the whole document) */
  visible: boolean
  focus: StepFocus | null
  /** The selected step (the first, when several are) or null */
  onSelect(id: string | null): void
  /** A card was clicked, selected already or not (onSelect only tells of a selection that changed) */
  onNodeClick?(id: string): void
  /** `coalesce` / `held`: as canvasSession's change (typing into one field is one undo step) */
  onChange(next: Graph, coalesce?: string, held?: boolean): void
  /**
   * A double-click on the empty canvas. `at`: the raw cursor point in flow coordinates (not a card's
   * top-left; the editor places the new step from it with freeSpot); `screen`: the cursor on screen.
   */
  onPaneDoubleClick?(at: Spot, screen: Spot): void
  /** A palette item dropped on the canvas. `at`: the new card's top-left in flow coordinates (centred on the cursor) */
  onDropKind?(kind: string, at: Spot): void
  /** The canvas's element, for the editor to find its centre */
  containerRef?: React.Ref<HTMLDivElement>
  /** The project's quick buttons, session types and tags, for the cards' lines (W6a) */
  refs?: WorkflowRefs
  /**
   * Run mode: the graph is a run's snapshot. Each card shows its last record's status (and ×N when a loop
   * ran it N times), the connections the run took are highlighted, nothing can be moved, connected or
   * deleted, and a step named by a deleted quick button, type or tag reads as its id. Pass `readOnly` too.
   */
  marks?: RunMarks
  /** The server keeps notes and frames (`workflowBoard`): without it the canvas draws and offers none */
  board?: boolean
}

/** How the canvas fits its steps when it opens (and when its owner fits it again) */
export const CANVAS_FIT = { padding: 0.2, maxZoom: 1 } as const

export function WorkflowCanvas({ graph, problems, readOnly, visible, focus, onSelect, onNodeClick, onChange, onPaneDoubleClick, onDropKind, containerRef, refs, marks, board = false }: Props): React.JSX.Element {
  const [nodes, setNodes, onNodesChange] = useNodesState<CanvasNode>([])
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([])
  const flow = useReactFlow()
  const current = useRef(graph)
  current.current = graph
  const box = useRef<HTMLDivElement | null>(null)
  const setBox = useCallback(
    (el: HTMLDivElement | null) => {
      box.current = el
      if (typeof containerRef === 'function') containerRef(el)
      else if (containerRef) containerRef.current = el
    },
    [containerRef]
  )

  /** A board item just added: selected (and the rest deselected) when its card first appears */
  const selectNew = useRef<string | null>(null)

  // No board on a run's graph, nor where the server doesn't keep one (no workflowBoard)
  const noBoard = !!marks || !board
  // Cards follow the graph, keeping what React Flow knows of each: its measured size, its selection, a
  // drag in progress. An unchanged card keeps its object, so React Flow doesn't render it again. The
  // board (notes and frames) is drawn on the edit canvas only, never on a run's.
  useEffect(() => {
    setNodes((prev) => {
      const was = new Map(prev.map((n) => [n.id, n]))
      const steps = flowNodes(graph, problems, marks?.status, marks?.result, refs, marks ? 'id' : 'notFound').map((made): CanvasNode => {
        const times = marks?.runs.get(made.id) ?? 0
        const n: StepNode = marks ? { ...made, deletable: false, data: times > 1 ? { ...made.data, runs: times } : made.data } : made
        const old = was.get(n.id)
        if (!old || !isStep(old)) return n
        const position = old.dragging ? old.position : n.position
        if (samePosition(old.position, position) && old.deletable === n.deletable && sameData(old.data, n.data)) return old
        return { ...old, ...n, position, selected: old.selected }
      })
      const boardCards = noBoard
        ? []
        : boardFlowNodes(graph, !readOnly).map((made): CanvasNode => {
            const n = made as CanvasNode
            const old = was.get(n.id)
            if (!old) return n
            const position = old.dragging ? old.position : n.position
            const same = samePosition(old.position, position) && old.width === n.width && old.height === n.height && old.deletable === n.deletable && JSON.stringify(old.data) === JSON.stringify(n.data)
            return same ? old : ({ ...old, ...n, position, selected: old.selected } as CanvasNode)
          })
      // Frames behind (first), then steps, then notes
      let next = [...boardCards.filter((n) => n.type === 'frame'), ...steps, ...boardCards.filter((n) => n.type === 'note')]
      const fresh = selectNew.current
      if (fresh && !was.has(fresh) && next.some((n) => n.id === fresh)) {
        selectNew.current = null
        next = next.map((n) => (n.id === fresh ? { ...n, selected: true } : n.selected ? { ...n, selected: false } : n))
      }
      return next.length === prev.length && next.every((n, i) => n === prev[i]) ? prev : next
    })
  }, [graph, problems, refs, marks, readOnly, noBoard, setNodes])
  useEffect(() => {
    setEdges((prev) => {
      const was = new Map(prev.map((e) => [e.id, e]))
      const next = flowEdges(graph, marks?.taken).map((made): Edge => {
        const e: Edge = marks ? { ...made, selectable: false, deletable: false } : made
        const old = was.get(e.id)
        if (old && old.source === e.source && old.sourceHandle === e.sourceHandle && old.target === e.target && old.label === e.label && old.className === e.className) return old
        return { ...e, selected: old?.selected ?? false }
      })
      return next.length === prev.length && next.every((e, i) => e === prev[i]) ? prev : next
    })
  }, [graph, marks, setEdges])

  useEffect(() => {
    if (!focus) return
    setNodes((prev) => prev.map((n) => ({ ...n, selected: n.id === focus.id })))
    const n = current.current.nodes.find((x) => x.id === focus.id)
    const el = box.current
    if (!n || !el) return
    // Only a card outside what the canvas shows is brought into view, at the zoom it has (never raised)
    const { x, y, zoom } = flow.getViewport()
    const size = flow.getInternalNode(n.id)?.measured
    const w = (size?.width ?? CARD_WIDTH) * zoom
    const h = (size?.height ?? CARD_MID_Y * 2) * zoom
    const left = n.position.x * zoom + x
    const top = n.position.y * zoom + y
    const inView = left >= 0 && top >= 0 && left + w <= el.clientWidth && top + h <= el.clientHeight
    if (!inView) void flow.setCenter(n.position.x + CARD_WIDTH / 2, n.position.y + CARD_MID_Y, { zoom, duration: 200 })
  }, [focus, flow, setNodes])

  // The board's cards edit the current graph through this; `editing`: the card whose text is being typed
  const [editing, setEditing] = useState<string | null>(null)
  const boardActions = useMemo<BoardActions>(() => ({ change: (edit, coalesce, held) => onChange(edit(current.current), coalesce, held), editing, setEditing }), [onChange, editing])
  /** Measured step sizes, for wrapping steps in a frame and for a frame's members */
  const stepSizes = useCallback(
    (): Map<string, BoardSize> =>
      new Map(
        current.current.nodes.map((n) => {
          const m = flow.getInternalNode(n.id)?.measured
          return [n.id, { w: m?.width ?? DEFAULT_STEP_SIZE.w, h: m?.height ?? DEFAULT_STEP_SIZE.h }]
        })
      ),
    [flow]
  )
  const viewCentre = (): Spot => {
    const r = box.current?.getBoundingClientRect()
    return r ? flow.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) : { x: 0, y: 0 }
  }
  const onAddNote = (): void => {
    const added = addNote(current.current, viewCentre())
    if (!added) return
    selectNew.current = noteFlowId(added.id)
    onChange(added.graph)
    setEditing(noteFlowId(added.id))
  }
  const onAddFrame = (): void => {
    const picked = flow.getNodes().filter((n) => n.selected && n.type === 'step').map((n) => n.id)
    const added = addFrame(current.current, viewCentre(), picked, stepSizes())
    if (!added) return
    selectNew.current = frameFlowId(added.id)
    onChange(added.graph)
    setEditing(frameFlowId(added.id))
  }

  // A dragged frame carries what lies fully inside it. React Flow moves only the frame (and whatever is
  // selected with it); the members follow it here while it moves, and settle with it in one graph edit.
  const carry = useRef<{ frame: string; start: Spot; members: Map<string, Spot> } | null>(null)
  const onNodeDragStart = useCallback(
    (_e: MouseEvent | TouchEvent, node: CanvasNode, dragged: CanvasNode[]) => {
      carry.current = null
      const b = boardIdOf(node.id)
      if (readOnly || b?.kind !== 'frame') return
      // React Flow already moves what it drags with the frame: the selection when the frame was selected,
      // else the frame alone (whatever the selection said)
      const moving = new Set(dragged.map((n) => n.id))
      const members = new Map<string, Spot>()
      for (const id of frameMembers(current.current, b.id, stepSizes())) {
        if (moving.has(id)) continue
        const n = flow.getNode(id)
        if (n) members.set(id, { ...n.position })
      }
      carry.current = { frame: node.id, start: { ...node.position }, members }
    },
    [readOnly, flow, stepSizes]
  )
  const onNodeDrag = useCallback(
    (_e: MouseEvent | TouchEvent, node: CanvasNode) => {
      const c = carry.current
      if (!c || c.frame !== node.id || c.members.size === 0) return
      const dx = node.position.x - c.start.x
      const dy = node.position.y - c.start.y
      setNodes((prev) =>
        prev.map((n) => {
          const s = c.members.get(n.id)
          return s ? { ...n, position: { x: s.x + dx, y: s.y + dy } } : n
        })
      )
    },
    [setNodes]
  )

  // A settled move: React Flow emits position changes with `dragging: false` at a drag's end (when
  // something moved) and for each arrow-key step, which never calls onNodeDragStop. A frame's settled
  // move takes its carried members with it, in the same edit (one undo step).
  const handleNodesChange = useCallback(
    (changes: NodeChangeset<CanvasNode>) => {
      onNodesChange(changes)
      if (readOnly) return
      const moved = new Map<string, Spot>()
      for (const c of changes.getByType('position')) if (c.dragging === false && c.position) moved.set(c.id, c.position)
      if (moved.size === 0) return
      const c = carry.current
      if (c && moved.has(c.frame)) {
        const end = moved.get(c.frame)!
        for (const [id, s] of c.members) if (!moved.has(id)) moved.set(id, { x: s.x + end.x - c.start.x, y: s.y + end.y - c.start.y })
        carry.current = null
      }
      onChange(moveCanvasItems(current.current, moved))
    },
    [onNodesChange, onChange, readOnly]
  )
  const onConnect = useCallback(
    (c: Connection) => {
      const next = connect(current.current, c.source, c.sourceHandle ?? 'next', c.target)
      if (next) onChange(next)
    },
    [onChange]
  )
  const isValidConnection = useCallback((c: Connection | Edge) => connectBlocked(current.current, c.source, c.sourceHandle ?? '', c.target) === null, [])
  const onDelete = useCallback(
    ({ nodes: gone, edges: cut }: { nodes: CanvasNode[]; edges: Edge[] }) => {
      const steps = gone.filter(isStep).map((n) => n.id)
      const board = gone.filter((n) => !isStep(n)).map((n) => n.id)
      onChange(removeBoardItems(removeElements(current.current, steps, cut.map((e) => e.id)), board))
    },
    [onChange]
  )
  // Only with focus in the canvas: a selection left behind must not go when Backspace is pressed elsewhere
  const onBeforeDelete = useCallback(async () => !!box.current && box.current.contains(document.activeElement), [])
  // Only steps select in the side panel: a note or frame picked alone reads as nothing selected
  const onSelectionChange = useCallback(({ nodes: picked }: OnSelectionChangeParams) => onSelect(picked.find((n) => n.type === 'step')?.id ?? null), [onSelect])
  const handleNodeClick = useCallback(
    (_e: React.MouseEvent, n: CanvasNode) => {
      if (isStep(n)) onNodeClick?.(n.id)
    },
    [onNodeClick]
  )

  const onDoubleClick = (e: React.MouseEvent): void => {
    if (readOnly || !onPaneDoubleClick) return
    if (!(e.target instanceof Element) || !e.target.classList.contains('react-flow__pane')) return
    onPaneDoubleClick(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }), { x: e.clientX, y: e.clientY })
  }
  const onDragOver = (e: React.DragEvent): void => {
    if (readOnly || !e.dataTransfer.types.includes(STEP_DRAG_TYPE)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const onDrop = (e: React.DragEvent): void => {
    const kind = e.dataTransfer.getData(STEP_DRAG_TYPE)
    if (readOnly || !kind || !onDropKind) return
    e.preventDefault()
    const at = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    onDropKind(kind, { x: at.x - CARD_WIDTH / 2, y: at.y - CARD_MID_Y })
  }

  return (
    <BoardContext.Provider value={boardActions}>
      <div className={`wf-canvas${marks ? ' wf-run-graph' : ''}`} ref={setBox} onDoubleClick={onDoubleClick} onDragOver={onDragOver} onDrop={onDrop}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          onNodesChange={handleNodesChange}
          onNodeDragStart={onNodeDragStart}
          onNodeDrag={onNodeDrag}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          isValidConnection={isValidConnection}
          onBeforeDelete={onBeforeDelete}
          onDelete={onDelete}
          onSelectionChange={onSelectionChange}
          onNodeClick={handleNodeClick}
          nodesDraggable={!readOnly}
          nodesConnectable={!readOnly}
          deleteKeyCode={readOnly || !visible ? null : DELETE_KEYS}
          zoomOnDoubleClick={false}
          fitView
          fitViewOptions={CANVAS_FIT}
          minZoom={0.2}
          maxZoom={1.5}
          // A selected frame stays behind the steps (zIndex -1) instead of rising above them
          elevateNodesOnSelect={false}
        >
          {!noBoard && (
            <Panel position="top-right" className="wf-board-add">
              <button type="button" disabled={readOnly} onClick={onAddNote}>
                + Note
              </button>
              <button type="button" disabled={readOnly} onClick={onAddFrame} title="Select two or more steps first to wrap them">
                + Frame
              </button>
            </Panel>
          )}
          <Background gap={16} />
          <Controls showInteractive={false} />
          {!marks && <MiniMap pannable zoomable />}
        </ReactFlow>
      </div>
    </BoardContext.Provider>
  )
}
