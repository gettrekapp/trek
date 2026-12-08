// The canvas's board cards: a sticky note and a labeled frame (workflowBoard.ts). Their edits go through
// BoardContext, which the canvas provides with its current graph and its onChange, so a card never holds
// a stale graph. Text is edited in place: double-click to start; blur or Esc ends it. While typing, the
// field shows its own copy of the text (the graph's copy comes back a render later, through the canvas's
// node sync), so the caret doesn't jump; the graph's copy wins whenever it changes (an undo, say).
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { NodeResizer, NodeToolbar, Position } from '@xyflow/react'
import type { Node, NodeProps, ResizeDragEvent, ResizeParams } from '@xyflow/react'
import { BOARD_COLORS, BOARD_MIN_SIZE, MAX_FRAME_LABEL, MAX_NOTE_TEXT } from '../../../../shared/model/workflows.ts'
import type { BoardColor } from '../../../../shared/model/workflows'
import type { Graph } from '../../workflowGraph'
import { frameFlowId, noteFlowId, removeBoardItems, resizeBoardItem, setBoardColor, setFrameLabel, setNoteText } from '../../workflowBoard'
import type { FrameCardData, NoteCardData } from '../../workflowFlow'

export type NoteNode = Node<NoteCardData, 'note'>
export type FrameNode = Node<FrameCardData, 'frame'>

export interface BoardActions {
  /**
   * Apply `edit` to the canvas's current graph; `coalesce` joins typing into one undo step (`held`: however
   * long the pauses, so the key must be new for each edit session)
   */
  change(edit: (g: Graph) => Graph, coalesce?: string, held?: boolean): void
  /** The flow id whose text is being edited (a new note or frame starts in edit) */
  editing: string | null
  setEditing(flowId: string | null): void
}

export const BoardContext = createContext<BoardActions | null>(null)

function useBoard(): BoardActions {
  const board = useContext(BoardContext)
  if (!board) throw new Error('A board card must be inside BoardContext')
  return board
}

const COLOR_NAMES: Record<BoardColor, string> = { yellow: 'Yellow', green: 'Green', blue: 'Blue', pink: 'Pink', grey: 'Grey' }

function BoardBar({ flowId, color, label }: { flowId: string; color: BoardColor; label: string }): React.JSX.Element {
  const board = useBoard()
  return (
    <div className="wf-board-bar nodrag" role="toolbar" aria-label={`${label} options`}>
      {BOARD_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          className={`wf-board-swatch wf-board-${c}`}
          aria-label={COLOR_NAMES[c]}
          title={COLOR_NAMES[c]}
          aria-pressed={c === color}
          onClick={() => board.change((g) => setBoardColor(g, flowId, c))}
        />
      ))}
      <button type="button" className="wf-board-delete" onClick={() => board.change((g) => removeBoardItems(g, [flowId]))}>
        Delete
      </button>
    </div>
  )
}

let editSeq = 0

/**
 * Whether this card's text is being edited, the calls that start and end it, and the edit's coalesce key:
 * new each time an edit starts, so one edit (pauses and all) is one undo step and the next is another
 */
function useInPlace(flowId: string): { editing: boolean; key: string; start(): void; stop(): void } {
  const board = useBoard()
  const editing = board.editing === flowId
  const [key, setKey] = useState(flowId)
  const [was, setWas] = useState(false)
  if (editing !== was) {
    // Set during render (React's "adjust state when a prop changes"), so the first keystroke already has it
    setWas(editing)
    if (editing) setKey(`${flowId}:${++editSeq}`)
  }
  return { editing, key, start: () => board.setEditing(flowId), stop: () => board.setEditing(null) }
}

/** The field's own copy of `value`, reset whenever the graph's copy changes */
function useTyped(value: string): [string, (v: string) => void] {
  const [typed, setTyped] = useState(value)
  useEffect(() => setTyped(value), [value])
  return [typed, setTyped]
}

function BoardResizer({ flowId, visible }: { flowId: string; visible: boolean }): React.JSX.Element {
  const board = useBoard()
  const onResizeEnd = (_e: ResizeDragEvent, p: ResizeParams): void => board.change((g) => resizeBoardItem(g, flowId, { x: p.x, y: p.y, w: p.width, h: p.height }))
  return <NodeResizer isVisible={visible} minWidth={BOARD_MIN_SIZE} minHeight={BOARD_MIN_SIZE} onResizeEnd={onResizeEnd} />
}

export function BoardNoteCard({ data, selected }: NodeProps<NoteNode>): React.JSX.Element {
  const board = useBoard()
  const flowId = noteFlowId(data.boardId)
  const edit = useInPlace(flowId)
  const [typed, setTyped] = useTyped(data.text)
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (edit.editing) area.current?.focus()
  }, [edit.editing])
  return (
    <div className={`wf-note wf-board-${data.color}${selected ? ' selected' : ''}`} data-note={data.boardId}>
      {data.editable && <BoardResizer flowId={flowId} visible={!!selected} />}
      {data.editable && (
        <NodeToolbar isVisible={!!selected && !edit.editing} position={Position.Top}>
          <BoardBar flowId={flowId} color={data.color} label="Note" />
        </NodeToolbar>
      )}
      {edit.editing && data.editable ? (
        <textarea
          ref={area}
          className="wf-note-text nodrag nowheel"
          aria-label="Note text"
          maxLength={MAX_NOTE_TEXT}
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value)
            board.change((g) => setNoteText(g, data.boardId, e.target.value), edit.key, true)
          }}
          onBlur={edit.stop}
          onKeyDown={(e) => {
            if (e.key === 'Escape') edit.stop()
            // Backspace/Delete typed here edit the text; React Flow's delete key ignores fields already
            e.stopPropagation()
          }}
        />
      ) : (
        <div className="wf-note-text" onDoubleClick={() => data.editable && edit.start()}>
          {data.text || <span className="wf-board-placeholder">{data.editable ? 'Double-click to write a note' : 'Empty note'}</span>}
        </div>
      )}
    </div>
  )
}

export function BoardFrameCard({ data, selected }: NodeProps<FrameNode>): React.JSX.Element {
  const board = useBoard()
  const flowId = frameFlowId(data.boardId)
  const edit = useInPlace(flowId)
  const [typed, setTyped] = useTyped(data.label)
  return (
    <div className={`wf-frame wf-board-${data.color}${selected ? ' selected' : ''}`} data-frame={data.boardId}>
      {data.editable && <BoardResizer flowId={flowId} visible={!!selected} />}
      {data.editable && (
        <NodeToolbar isVisible={!!selected && !edit.editing} position={Position.Top} align="start">
          <BoardBar flowId={flowId} color={data.color} label="Frame" />
        </NodeToolbar>
      )}
      <div className="wf-frame-head" onDoubleClick={() => data.editable && edit.start()}>
        {edit.editing && data.editable ? (
          <input
            autoFocus
            type="text"
            className="wf-frame-label nodrag"
            aria-label="Frame label"
            maxLength={MAX_FRAME_LABEL}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value)
              board.change((g) => setFrameLabel(g, data.boardId, e.target.value), edit.key, true)
            }}
            onBlur={edit.stop}
            onKeyDown={(e) => {
              if (e.key === 'Escape' || e.key === 'Enter') edit.stop()
              e.stopPropagation()
            }}
          />
        ) : (
          <span className="wf-frame-label">{data.label || (data.editable && <span className="wf-board-placeholder">Double-click to name</span>)}</span>
        )}
      </div>
    </div>
  )
}

export const BOARD_NODE_TYPES = { note: BoardNoteCard, frame: BoardFrameCard }
