// src/renderer/src/components/workflows/WorkflowSidePanel.tsx
// The panel beside the canvas: its left edge drags its width (remembered per mode), a button folds it
// to a rail. It knows nothing about what it shows.
import { useRef, useState } from 'react'
import { sidePanelWidth, type WorkspaceMode } from '../../workflowLayout'
import { useWorkflowLayout } from './useWorkflowLayout'

interface Props {
  mode: WorkspaceMode
  /** Names the panel for assistive tech: "Workflow settings", "Step" */
  label: string
  children: React.ReactNode
}

const KEY_STEP = 16

export function WorkflowSidePanel({ mode, label, children }: Props): React.JSX.Element {
  const [layout, update] = useWorkflowLayout()
  const root = useRef<HTMLElement>(null)
  /** The width under the pointer while its edge is dragged */
  const [dragged, setDragged] = useState<number | null>(null)

  const room = (): number => root.current?.parentElement?.getBoundingClientRect().width ?? Infinity
  const store = (width: number): void => update({ width: { ...layout.width, [mode]: width } })

  if (layout.panelCollapsed) {
    return (
      <button type="button" className="wf-side-rail" aria-label={`Show ${label.toLowerCase()}`} title="Show the panel" onClick={() => update({ panelCollapsed: false })}>
        ‹
      </button>
    )
  }

  const width = dragged ?? sidePanelWidth(layout.width[mode], Infinity, mode)
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragged(width)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragged === null) return
    const right = root.current?.getBoundingClientRect().right ?? e.clientX
    setDragged(sidePanelWidth(right - e.clientX, room(), mode))
  }
  const onPointerUp = (): void => {
    if (dragged === null) return
    store(dragged)
    setDragged(null)
  }
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    store(sidePanelWidth(width + (e.key === 'ArrowLeft' ? KEY_STEP : -KEY_STEP), room(), mode))
  }

  return (
    <aside className="wf-side" ref={root} aria-label={label} style={{ width }}>
      <div
        className="wf-side-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Panel width"
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      />
      <button type="button" className="wf-side-collapse wf-quiet" aria-label={`Hide ${label.toLowerCase()}`} title="Hide the panel" onClick={() => update({ panelCollapsed: true })}>
        ›
      </button>
      <div className="wf-side-body">{children}</div>
    </aside>
  )
}
