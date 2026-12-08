// src/renderer/src/components/workflows/WorkflowSidePanel.tsx
// The panel beside the canvas: its left edge drags its width (remembered per mode), a button folds it
// to a rail, and it unfolds when its owner says there is something new to see (expandSeq). It knows
// nothing about what it shows.
import { useEffect, useRef, useState } from 'react'
import { SIDE_PANEL_MIN, sidePanelMax, sidePanelWidth, type WorkspaceMode } from '../../workflowLayout'
import { useWorkflowLayout } from './useWorkflowLayout'

interface Props {
  mode: WorkspaceMode
  /** Names the panel for assistive tech: "Workflow settings", "Step" */
  label: string
  /** Each new value (not 0) unfolds a folded panel: what it shows was just asked for */
  expandSeq: number
  children: React.ReactNode
}

const KEY_STEP = 16

export function WorkflowSidePanel({ mode, label, expandSeq, children }: Props): React.JSX.Element {
  const [layout, update] = useWorkflowLayout()
  const collapsed = layout.panelCollapsed
  const root = useRef<HTMLElement>(null)
  /** The width under the pointer while its edge is dragged */
  const [dragged, setDragged] = useState<number | null>(null)
  /** The widest it may be in the room its parent has now (null until measured) */
  const [most, setMost] = useState<number | null>(null)

  const room = (): number => root.current?.parentElement?.getBoundingClientRect().width ?? Infinity
  // From the widths stored now: another window of the project may have stored the other mode's since this one read them
  const store = (width: number): void => update((stored) => ({ width: { ...stored.width, [mode]: width } }))

  const expanded = useRef(0)
  useEffect(() => {
    if (expandSeq === expanded.current) return
    expanded.current = expandSeq
    if (collapsed) update({ panelCollapsed: false })
  }, [expandSeq, collapsed, update])

  useEffect(() => {
    const parent = root.current?.parentElement
    if (!parent) return
    const measure = (): void => {
      const width = parent.getBoundingClientRect().width
      // Hidden (Runs shows): no room to speak of, the last one known holds
      if (width > 0) setMost(sidePanelMax(width))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [collapsed])

  if (collapsed) {
    return (
      <button type="button" className="wf-side-rail" aria-label={`Show ${label.toLowerCase()}`} title="Show the panel" onClick={() => update({ panelCollapsed: false })}>
        ‹
      </button>
    )
  }

  const width = dragged ?? sidePanelWidth(layout.width[mode], Infinity, mode)
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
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
        aria-valuenow={most === null ? width : Math.min(width, most)}
        aria-valuemin={SIDE_PANEL_MIN}
        aria-valuemax={most ?? undefined}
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
