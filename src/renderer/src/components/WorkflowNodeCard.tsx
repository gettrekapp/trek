// A step on the canvas (React Flow custom node `step`): its kind in a header coloured by group, its
// id, its problems, a one-line summary, an input on the left (not the trigger) and a labelled
// output per port on the right. The canvas's run mode uses it too, with the step's status.
import { Handle, Position } from '@xyflow/react'
import type { Node, NodeProps } from '@xyflow/react'
import type { StepCardData } from '../workflowFlow'
import { STEP_STATUS_WORDS } from '../workflowRuns'

export type StepNode = Node<StepCardData, 'step'>

export function WorkflowNodeCard({ data, selected }: NodeProps<StepNode>): React.JSX.Element {
  const classes = ['wf-node', `group-${data.group}`, selected ? 'selected' : '', data.status ? `status-${data.status}` : '', data.errors > 0 ? 'has-errors' : '', data.unreachable ? 'unreachable' : '']
  return (
    <div className={classes.filter((c) => c !== '').join(' ')} data-step={data.nodeId}>
      {data.hasInput && <Handle type="target" position={Position.Left} className="wf-handle-in" />}
      <div className="wf-node-head">
        <span className="wf-node-label">{data.label}</span>
        <code className="wf-node-id">{data.nodeId}</code>
        {data.errors > 0 && (
          <span className="wf-node-problems" role="img" title={`${data.errors} problem${data.errors === 1 ? '' : 's'}`} aria-label={`${data.errors} problem${data.errors === 1 ? '' : 's'}`}>
            ⚠ {data.errors}
          </span>
        )}
        {data.runs !== undefined && data.runs > 1 && (
          <span className="wf-node-runs" title={`Ran ${data.runs} times`} aria-label={`Ran ${data.runs} times`}>
            ×{data.runs}
          </span>
        )}
        {data.status && <span className="wf-node-status">{STEP_STATUS_WORDS[data.status]}</span>}
      </div>
      <div className="wf-node-summary" title={data.summary}>
        {data.summary}
      </div>
      {data.result && (
        <div className="wf-node-result" title={data.result}>
          {data.result}
        </div>
      )}
      {data.ports.length > 0 && (
        <div className="wf-node-ports">
          {data.ports.map((port) => (
            <div key={port} className={`wf-node-port port-${port}`}>
              <span>{port}</span>
              <Handle type="source" id={port} position={Position.Right} className="wf-handle-out" />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** React Flow's nodeTypes: a module constant, so it never changes between renders */
export const STEP_NODE_TYPES = { step: WorkflowNodeCard }
