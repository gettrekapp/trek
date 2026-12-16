// Run handling (H2 review): where the focus goes after a step's action is sent, its question goes back, or its refusal is
// dismissed. Pure over anything with isConnected/disabled (DOM elements in the window, plain objects in tests).

export interface Focusable {
  isConnected: boolean
  disabled?: boolean
}

/**
 * The element to focus, or null to leave the focus where it is. The user left it alone if it is still on what sent the
 * action, or was lost (on `body`, on nothing, or on an element since removed). Then it goes to the first candidate that
 * is there and enabled: the record's ⋯, the run's Pause button, the run view. If the user moved it anywhere else in the
 * meantime, it stays there
 */
export function refocusTarget<T extends Focusable>(p: { active: T | null; body: T | null; sentFrom: T | null; candidates: readonly (T | null)[] }): T | null {
  const lost = p.active === null || p.active === p.body || p.active === p.sentFrom || !p.active.isConnected
  if (!lost) return null
  return p.candidates.find((c): c is T => c !== null && c.isConnected && c.disabled !== true) ?? null
}
