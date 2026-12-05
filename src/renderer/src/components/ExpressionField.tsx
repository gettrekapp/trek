// A step's text field that reads properties: a template ({{ ticket.id }}), a command, or an If
// condition. Offers the properties in the step's scope as they are typed, and shows the field's
// type problems inline with where they are.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PropertyType } from '../../../shared/model/workflows'
import type { Completion, FieldKind } from '../workflowScope'
import { LIVE_FIELD, applyCompletion, completionAt, fieldProblems, scopePaths } from '../workflowScope'

export interface ExpressionFieldProps {
  label: string
  kind: FieldKind
  value: string
  scope: PropertyType
  disabled: boolean
  onChange(text: string): void
  multiline?: boolean
  placeholder?: string
  /** A line under the label */
  hint?: string
}

type FieldElement = HTMLInputElement | HTMLTextAreaElement

/** Keys that move the caret: the open list was for where it was, so it closes */
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])

export function ExpressionField({ label, kind, value, scope, disabled, onChange, multiline, placeholder, hint }: ExpressionFieldProps): React.JSX.Element {
  const id = useId()
  const listId = `${id}-list`
  const field = useRef<FieldElement | null>(null)
  const list = useRef<HTMLUListElement | null>(null)
  const paths = useMemo(() => scopePaths(scope), [scope])
  const problems = useMemo(() => fieldProblems(kind, value, scope), [kind, value, scope])
  const [open, setOpen] = useState<Completion | null>(null)
  const [active, setActive] = useState(0)
  const at = open ? Math.min(active, open.items.length - 1) : 0
  /** A pick's caret, put back once its text is in the field (cleared by the field's own typing) */
  const pendingCaret = useRef<number | null>(null)

  useLayoutEffect(() => {
    const caret = pendingCaret.current
    const el = field.current
    if (caret === null || !el || el.value !== value) return
    pendingCaret.current = null
    el.setSelectionRange(caret, caret)
    el.focus()
  }, [value])

  // The active item stays in view as the arrows move through a long list
  useEffect(() => {
    if (open) list.current?.children[at]?.scrollIntoView({ block: 'nearest' })
  }, [open, at])

  const look = (el: FieldElement): void => {
    setOpen(completionAt(el.value, el.selectionStart ?? el.value.length, paths, kind))
    setActive(0)
  }
  const pick = (path: string): void => {
    if (!open) return
    const r = applyCompletion(value, open, path, kind)
    setOpen(null)
    if (r.text === value) {
      // Nothing changes, so no render puts the caret back: it moves now
      field.current?.setSelectionRange(r.caret, r.caret)
      return
    }
    // Once React has put the new text in: the caret after the path
    pendingCaret.current = r.caret
    onChange(r.text)
  }
  const onKeyDown = (e: React.KeyboardEvent<FieldElement>): void => {
    // An input method is composing: its keys are its own
    if (e.nativeEvent.isComposing) return
    if (!open) {
      if (e.key === ' ' && e.ctrlKey) {
        e.preventDefault()
        look(e.currentTarget)
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((at + 1) % open.items.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((at - 1 + open.items.length) % open.items.length)
    } else if (e.key === 'Tab' && e.shiftKey) {
      // Focus moves back as usual; the list goes
      setOpen(null)
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      pick(open.items[at].path)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(null)
    } else if (CARET_KEYS.has(e.key)) {
      setOpen(null)
    }
  }

  const common = {
    id,
    value,
    disabled,
    placeholder,
    spellCheck: false,
    role: 'combobox',
    'aria-autocomplete': 'list' as const,
    'aria-expanded': open !== null,
    'aria-controls': open ? listId : undefined,
    'aria-activedescendant': open ? `${listId}-${at}` : undefined,
    'aria-invalid': problems.length > 0 ? true : undefined,
    'aria-describedby': [hint ? `${id}-hint` : '', problems.length > 0 ? `${id}-problems` : ''].filter((d) => d !== '').join(' ') || undefined,
    className: `wf-expr${kind === 'template' ? '' : ' mono'}`,
    ref: (el: FieldElement | null) => {
      field.current = el
    },
    onKeyDown,
    onBlur: () => setOpen(null),
    onClick: () => setOpen(null)
  }

  return (
    <div className="wf-field">
      <label htmlFor={id} className="wf-field-label">
        {label}
      </label>
      {hint && (
        <span id={`${id}-hint`} className="wf-field-hint muted">
          {hint}
        </span>
      )}
      <div className="wf-field-box">
        {multiline ? (
          <textarea
            {...common}
            rows={kind === 'expr' ? 2 : 4}
            onChange={(e) => {
              pendingCaret.current = null
              onChange(e.target.value)
              look(e.target)
            }}
          />
        ) : (
          <input
            type="text"
            {...common}
            onChange={(e) => {
              pendingCaret.current = null
              onChange(e.target.value)
              look(e.target)
            }}
          />
        )}
        {open && (
          <ul
            id={listId}
            ref={list}
            role="listbox"
            aria-label={`${label}: properties`}
            className="wf-complete"
            // The list's scrollbar and padding don't take focus from the field (its blur would close the list)
            onMouseDown={(e) => e.preventDefault()}
          >
            {open.items.map((item, i) => (
              <li
                key={item.path}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === at}
                className={i === at ? 'active' : ''}
                // mousedown, not click: the field's blur would close the list first
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(item.path)
                }}
              >
                <code>{item.path}</code>{' '}
                <span className="muted">
                  {item.label}
                  {item.live && <span className="wf-live">{LIVE_FIELD}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {problems.length > 0 && (
        <ul id={`${id}-problems`} className="wf-field-problems">
          {problems.map((p, i) => (
            <li key={i} className="error-text">
              {p.message}
              {p.near && (
                <>
                  {' '}
                  — near <code>{p.near}</code>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
