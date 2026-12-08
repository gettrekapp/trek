// src/renderer/src/components/workflows/useWorkflowLayout.ts
// The Workflows page's remembered layout (list collapsed, side panel collapsed and widths), kept in
// localStorage like the run graph's height. Two components use it (the page for the list, the side
// panel for itself), so a write merges into what is stored now, not into this component's copy.
import { useCallback, useState } from 'react'
import { DEFAULT_LAYOUT, LAYOUT_KEY, parseLayout, type StoredLayout } from '../../workflowLayout'

function read(): StoredLayout {
  try {
    return parseLayout(localStorage.getItem(LAYOUT_KEY))
  } catch {
    return DEFAULT_LAYOUT
  }
}

/** A change to the layout: the fields to set, or a function of the layout stored now (for a field built from it) */
export type LayoutPatch = Partial<StoredLayout> | ((stored: StoredLayout) => Partial<StoredLayout>)

export function useWorkflowLayout(): [StoredLayout, (patch: LayoutPatch) => void] {
  const [layout, setLayout] = useState(read)
  const update = useCallback((patch: LayoutPatch): void => {
    const stored = read()
    const next = { ...stored, ...(typeof patch === 'function' ? patch(stored) : patch) }
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
    } catch {
      // Storage refused (private mode, full): the layout holds for this page only
    }
    setLayout(next)
  }, [])
  return [layout, update]
}
