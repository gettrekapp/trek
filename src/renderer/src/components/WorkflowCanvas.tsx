// The editor's React Flow: the session's graph as cards and connections. Drags, connections and
// deletions become graph edits (workflowGraph.ts) handed to `onChange`. React Flow 13: its node and
// edge lists apply their own changesets (useNodesState / useEdgesState); the graph changes only
// through the higher-level callbacks (drag stop, connect, delete), and the lists follow the graph.
import { useCallback, useEffect, useRef } from 'react'
import { Background, Controls, MiniMap, ReactFlow, useEdgesState, useNodesState, useReactFlow } from '@xyflow/react'
import type { Connection, Edge, OnSelectionChangeParams } from '@xyflow/react'
import type { WorkflowProblem } from '../../../shared/model/workflows'
import { flowEdges, flowNodes } from '../workflowFlow'
import type { Graph, Spot } from '../workflowGraph'
import { connect, connectBlocked, moveNodes, removeElements } from '../workflowGraph'
import { STEP_NODE_TYPES } from './WorkflowNodeCard'
import type { StepNode } from './WorkflowNodeCard'

/** The palette's drag data type */
export const STEP_DRAG_TYPE = 'application/x-trek-workflow-step'

/** A card's size, for centring on one */
export const CARD_WIDTH = 220
const CARD_MID_Y = 40

/** A request to select a step and bring it into view: a new `seq` each time, so asking again works */
export interface StepFocus {
  id: string
  seq: number
}

interface Props {
  graph: Graph
  problems: readonly WorkflowProblem[]
  readOnly: boolean
  focus: StepFocus | null
  /** The selected step (the first, when several are) or null */
  onSelect(id: string | null): void
  onChange(next: Graph, coalesce?: string): void
  /** A double-click on the empty canvas: where, in the graph and on screen */
  onPaneDoubleClick?(at: Spot, screen: Spot): void
  /** A palette item dropped on the canvas */
  onDropKind?(kind: string, at: Spot): void
  /** The canvas's element, for the editor to find its centre */
  containerRef?: React.Ref<HTMLDivElement>
}

export function WorkflowCanvas({ graph, problems, readOnly, focus, onSelect, onChange, onPaneDoubleClick, onDropKind, containerRef }: Props): React.JSX.Element {
  const [nodes, setNodes, onNodesChange] = useNodesState<StepNode>([])
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([])
  const flow = useReactFlow()
  const current = useRef(graph)
  current.current = graph

  // Cards follow the graph, keeping what React Flow knows of each: its measured size, its selection, a drag in progress
  useEffect(() => {
    setNodes((prev) => {
      const was = new Map(prev.map((n) => [n.id, n]))
      return flowNodes(graph, problems).map((n): StepNode => {
        const old = was.get(n.id)
        return old ? { ...old, ...n, position: old.dragging ? old.position : n.position, selected: old.selected } : n
      })
    })
  }, [graph, problems, setNodes])
  useEffect(() => {
    setEdges((prev) => {
      const was = new Map(prev.map((e) => [e.id, e]))
      return flowEdges(graph).map((e): Edge => ({ ...e, selected: was.get(e.id)?.selected ?? false }))
    })
  }, [graph, setEdges])

  useEffect(() => {
    if (!focus) return
    setNodes((prev) => prev.map((n) => ({ ...n, selected: n.id === focus.id })))
    const n = current.current.nodes.find((x) => x.id === focus.id)
    if (n) void flow.setCenter(n.position.x + CARD_WIDTH / 2, n.position.y + CARD_MID_Y, { zoom: Math.max(flow.getZoom(), 0.8), duration: 200 })
  }, [focus, flow, setNodes])

  const onNodeDragStop = useCallback(
    (_e: unknown, _node: StepNode, dragged: StepNode[]) => onChange(moveNodes(current.current, new Map(dragged.map((n) => [n.id, n.position])))),
    [onChange]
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
  const onSelectionChange = useCallback(({ nodes: picked }: OnSelectionChangeParams) => onSelect(picked[0]?.id ?? null), [onSelect])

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
    <div className="wf-canvas" ref={containerRef} onDoubleClick={onDoubleClick} onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={STEP_NODE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStop={onNodeDragStop}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        onDelete={onDelete}
        onSelectionChange={onSelectionChange}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
        zoomOnDoubleClick={false}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.5}
      >
        <Background gap={16} />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable />
      </ReactFlow>
    </div>
  )
}
