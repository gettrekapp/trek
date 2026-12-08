// The editor's React Flow: the session's graph as cards and connections. Drags, connections and
// deletions become graph edits (workflowGraph.ts) handed to `onChange`. React Flow 13: its node and
// edge lists apply their own changesets (useNodesState / useEdgesState); the graph changes only
// through settled moves (a drag's end, an arrow key: position changes with `dragging: false`),
// connect and delete, and the lists follow the graph.
import { useCallback, useEffect, useRef } from 'react'
import { Background, Controls, MiniMap, ReactFlow, useEdgesState, useNodesState, useReactFlow } from '@xyflow/react'
import type { Connection, Edge, NodeChangeset, OnSelectionChangeParams } from '@xyflow/react'
import type { WorkflowProblem, WorkflowRefs } from '../../../shared/model/workflows'
import { flowEdges, flowNodes } from '../workflowFlow'
import type { RunMarks } from '../workflowFlow'
import type { Graph, Spot } from '../workflowGraph'
import { connect, connectBlocked, moveNodes, removeElements } from '../workflowGraph'
import { STEP_NODE_TYPES } from './WorkflowNodeCard'
import type { StepNode } from './WorkflowNodeCard'

/** The palette's drag data type */
export const STEP_DRAG_TYPE = 'application/x-trek-workflow-step'

/** A card's size, for centring on one */
export const CARD_WIDTH = 220
export const CARD_MID_Y = 40

/** A module constant: React Flow re-subscribes its key listener whenever this changes */
const DELETE_KEYS = ['Backspace', 'Delete']

const samePosition = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => a.x === b.x && a.y === b.y
const sameData = (a: StepNode['data'], b: StepNode['data']): boolean => JSON.stringify(a) === JSON.stringify(b)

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
  onChange(next: Graph, coalesce?: string): void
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
}

/** How the canvas fits its steps when it opens (and when its owner fits it again) */
export const CANVAS_FIT = { padding: 0.2, maxZoom: 1 } as const

export function WorkflowCanvas({ graph, problems, readOnly, visible, focus, onSelect, onNodeClick, onChange, onPaneDoubleClick, onDropKind, containerRef, refs, marks }: Props): React.JSX.Element {
  const [nodes, setNodes, onNodesChange] = useNodesState<StepNode>([])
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

  // Cards follow the graph, keeping what React Flow knows of each: its measured size, its selection, a
  // drag in progress. An unchanged card keeps its object, so React Flow doesn't render it again.
  useEffect(() => {
    setNodes((prev) => {
      const was = new Map(prev.map((n) => [n.id, n]))
      const next = flowNodes(graph, problems, marks?.status, marks?.result, refs, marks ? 'id' : 'notFound').map((made): StepNode => {
        const times = marks?.runs.get(made.id) ?? 0
        const n: StepNode = marks ? { ...made, deletable: false, data: times > 1 ? { ...made.data, runs: times } : made.data } : made
        const old = was.get(n.id)
        if (!old) return n
        const position = old.dragging ? old.position : n.position
        if (samePosition(old.position, position) && old.deletable === n.deletable && sameData(old.data, n.data)) return old
        return { ...old, ...n, position, selected: old.selected }
      })
      return next.length === prev.length && next.every((n, i) => n === prev[i]) ? prev : next
    })
  }, [graph, problems, refs, marks, setNodes])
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

  // A settled move: React Flow emits position changes with `dragging: false` at a drag's end (when
  // something moved) and for each arrow-key step, which never calls onNodeDragStop
  const handleNodesChange = useCallback(
    (changes: NodeChangeset<StepNode>) => {
      onNodesChange(changes)
      if (readOnly) return
      const moved = new Map<string, Spot>()
      for (const c of changes.getByType('position')) if (c.dragging === false && c.position) moved.set(c.id, c.position)
      if (moved.size > 0) onChange(moveNodes(current.current, moved))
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
    ({ nodes: gone, edges: cut }: { nodes: StepNode[]; edges: Edge[] }) =>
      onChange(removeElements(current.current, gone.map((n) => n.id), cut.map((e) => e.id))),
    [onChange]
  )
  // Only with focus in the canvas: a selection left behind must not go when Backspace is pressed elsewhere
  const onBeforeDelete = useCallback(async () => !!box.current && box.current.contains(document.activeElement), [])
  const onSelectionChange = useCallback(({ nodes: picked }: OnSelectionChangeParams) => onSelect(picked[0]?.id ?? null), [onSelect])
  const handleNodeClick = useCallback((_e: React.MouseEvent, n: StepNode) => onNodeClick?.(n.id), [onNodeClick])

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
    <div className={`wf-canvas${marks ? ' wf-run-graph' : ''}`} ref={setBox} onDoubleClick={onDoubleClick} onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={STEP_NODE_TYPES}
        onNodesChange={handleNodesChange}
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
      >
        <Background gap={16} />
        <Controls showInteractive={false} />
        {!marks && <MiniMap pannable zoomable />}
      </ReactFlow>
    </div>
  )
}
