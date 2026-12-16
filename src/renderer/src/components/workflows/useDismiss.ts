// src/renderer/src/components/workflows/useDismiss.ts
// A popover on the Workflows page (the toolbar's problems and ⋯ menu, a run step's ⋯ menu) closes on a click outside it or Esc.
import { useEffect, type RefObject } from 'react'

/** Closes a popover on a click outside it or Esc; Esc with the focus inside it hands the focus back to the button that opened it */
export function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      const inside = root.current?.contains(document.activeElement) ?? false
      close()
      if (inside) opener.current?.focus()
    }
    // In the capture phase: the canvas stops a mousedown from bubbling (d3-zoom, d3-drag)
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
    // close is a new function each render; open and root are what matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, root])
}
