// The steps to add: the palette (click adds at the canvas's centre, or drag onto the canvas) and the
// quick-add search a double-click on the canvas opens there.
import { useId, useRef, useState } from 'react'
import type { NodeKind } from '../../../shared/model/workflows'
import { NODE_DEFS } from '../../../shared/workflows/registry'
import type { Graph, PaletteGroup } from '../workflowGraph'
import { KIND_LINES, addBlocked, quickAddItems } from '../workflowGraph'
import { STEP_DRAG_TYPE } from './WorkflowCanvas'

interface PaletteProps {
  graph: Graph
  /** The groups this server offers (paletteGroups) */
  groups: readonly PaletteGroup[]
  disabled: boolean
  onAdd(kind: NodeKind): void
}

export function WorkflowPalette({ graph, groups, disabled, onAdd }: PaletteProps): React.JSX.Element {
  return (
    <nav className="wf-palette" aria-label="Steps to add">
      {groups.map((g) => (
        <section key={g.group} className="wf-palette-group">
          <h3>{g.title}</h3>
          {g.kinds.map((kind) => {
            const blocked = addBlocked(graph, kind)
            const off = disabled || blocked !== null
            return (
              <button
                key={kind}
                type="button"
                className={`wf-palette-item group-${g.group}`}
                data-kind={kind}
                disabled={off}
                title={blocked ?? KIND_LINES[kind]}
                draggable={!off}
                onDragStart={(e) => {
                  e.dataTransfer.setData(STEP_DRAG_TYPE, kind)
                  e.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={() => onAdd(kind)}
              >
                <span className="wf-palette-label">{NODE_DEFS[kind].label}</span>
                <span className="wf-palette-line">{KIND_LINES[kind]}</span>
              </button>
            )
          })}
        </section>
      ))}
    </nav>
  )
}

/** The popover's size (matches .wf-quick-add): the editor keeps it inside the canvas area */
export const QUICK_ADD_WIDTH = 280
export const QUICK_ADD_HEIGHT = 310

interface QuickAddProps {
  graph: Graph
  /** The groups this server offers (paletteGroups) */
  groups: readonly PaletteGroup[]
  /** Where it opens, in the editor's coordinates */
  left: number
  top: number
  onPick(kind: NodeKind): void
  onClose(): void
}

/** A search box and the kinds it matches: arrows move, Enter adds, Escape or a click away closes */
export function QuickAdd({ graph, groups, left, top, onPick, onClose }: QuickAddProps): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const items = quickAddItems(graph, query, groups)
  const at = Math.min(active, Math.max(items.length - 1, 0))
  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((at + 1) % Math.max(items.length, 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((at - 1 + items.length) % Math.max(items.length, 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (e.nativeEvent.isComposing) return
      if (items[at]) onPick(items[at])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }
  return (
    // a mousedown anywhere but the input would blur it and close the popover
    <div
      className="wf-quick-add"
      style={{ left, top }}
      onMouseDown={(e) => {
        if (e.target !== inputRef.current) e.preventDefault()
      }}
    >
      <input
        type="text"
        autoFocus
        ref={inputRef}
        placeholder="Add a step…"
        aria-label="Add a step"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={items[at] ? `${listId}-${at}` : undefined}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setActive(0)
        }}
        onKeyDown={onKey}
        onBlur={onClose}
      />
      <ul id={listId} role="listbox" className="wf-quick-add-list">
        {items.length === 0 && <li className="muted">{query.trim() === '' ? (addBlocked(graph, 'logic.end') ?? 'Nothing to add') : 'Nothing matches'}</li>}
        {items.map((kind, i) => (
          <li
            key={kind}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === at}
            className={i === at ? 'active' : ''}
            // mousedown, not click: the input's blur would close the list first
            onMouseDown={() => onPick(kind)}
            onMouseEnter={() => setActive(i)}
          >
            <strong>{NODE_DEFS[kind].label}</strong> <span className="muted">{KIND_LINES[kind]}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
