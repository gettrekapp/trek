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

export function useWorkflowLayout(): [StoredLayout, (patch: Partial<StoredLayout>) => void] {
  const [layout, setLayout] = useState(read)
  const update = useCallback((patch: Partial<StoredLayout>): void => {
    const next = { ...read(), ...patch }
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
    } catch {
      // Storage refused (private mode, full): the layout holds for this page only
    }
    setLayout(next)
  }, [])
  return [layout, update]
}
