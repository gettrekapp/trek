// A run's graph, read-only: the run's own snapshot (the workflow as it was when the run started),
// each step coloured by its last record's status (with ×N when a loop ran it N times), the connections it took highlighted. A click on a
// step shows its record below. Controlled without onNodesChange: React Flow 13 keeps the cards'
// measured sizes and handles in its own lookup while a card's object stays the same, and measures a
// new object again (hidden until then) — so a refetch of a live run keeps the cards that didn't change.
import { useMemo, useRef } from 'react'
import { Background, Controls, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import type { Edge } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { WorkflowRun } from '../../../shared/model/workflows'
import { flowEdges, flowNodes, runMarks } from '../workflowFlow'
import { STEP_NODE_TYPES } from './WorkflowNodeCard'
import { useWorkflowRefs } from './useWorkflowRefs'
import type { StepNode } from './WorkflowNodeCard'

/** A module constant: React Flow compares its options by identity */
const FIT_VIEW_OPTIONS = { padding: 0.2, maxZoom: 1 }

const sameCard = (a: StepNode, b: StepNode): boolean =>
  a.position.x === b.position.x && a.position.y === b.position.y && JSON.stringify(a.data) === JSON.stringify(b.data)

export function WorkflowRunGraph({ run, onPick }: { run: WorkflowRun; onPick(nodeId: string): void }): React.JSX.Element {
  /** The cards last drawn, by id: an unchanged card keeps its object */
  const drawn = useRef(new Map<string, StepNode>())
  const refs = useWorkflowRefs()
  const { nodes, edges } = useMemo(() => {
    const marks = runMarks(run)
    const graph = { nodes: run.snapshot.nodes, edges: run.snapshot.edges }
    // The project's lists name buttons, types and tags (W6a); one deleted since the run reads as its id, not "(not found)"
    const cards = flowNodes(graph, [], marks.status, marks.result, refs, 'id').map((n): StepNode => {
      const runs = marks.runs.get(n.id) ?? 0
      const data = runs > 1 ? { ...n.data, runs } : n.data
      const card: StepNode = { ...n, data, draggable: false, deletable: false, selectable: false }
      const old = drawn.current.get(n.id)
      return old && sameCard(old, card) ? old : card
    })
    drawn.current = new Map(cards.map((n) => [n.id, n]))
    return {
      nodes: cards,
      edges: flowEdges(graph, marks.taken).map((e): Edge => ({ ...e, selectable: false, deletable: false }))
    }
  }, [run, refs])
  return (
    <div className="wf-run-graph">
      <ReactFlowProvider>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={STEP_NODE_TYPES}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          zoomOnDoubleClick={false}
          fitView
          fitViewOptions={FIT_VIEW_OPTIONS}
          minZoom={0.2}
          maxZoom={1.5}
          onNodeClick={(_e, n) => onPick(n.id)}
        >
          <Background gap={16} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </ReactFlowProvider>
    </div>
  )
}
