// Worker servers: a worker's pty ids as home publishes them, `w<n>:<ptyId>`, so they never
// collide with home's own (n is the worker's index in home's runtime table, not saved).
const PREFIX = /^w(\d+):/

export function encodePtyId(index: number, ptyId: string): string {
  return `w${index}:${ptyId}`
}

/** The worker index and its own pty id, or undefined for one of home's ptys. */
export function decodePtyId(id: string): { index: number; ptyId: string } | undefined {
  const m = PREFIX.exec(id)
  if (!m) return undefined
  return { index: Number(m[1]), ptyId: id.slice(m[0].length) }
}
