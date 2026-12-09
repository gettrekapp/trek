// Worker servers 2c-2b: which server a worktree row is on, the main checkout of each server (home's own, and each
// worker's, which the overlay shows as a row since 2c-2b), the main checkout's tag, and what a worker can do for clients.
// Pure: the server, the desktop and the phone import it. `server` is the model's field (Worktree.server); the desktop's
// GitWorktreeInfo names it `worker`.

export type ServerRef = { id: string; name?: string }

type Row = { isMain?: boolean; server?: ServerRef; worker?: ServerRef }

/** 'home' for one of home's rows, else the worker's id */
export function serverIdOf(w: { server?: ServerRef; worker?: ServerRef }): string {
  return w.server?.id ?? w.worker?.id ?? 'home'
}

/** The row is `server`'s main checkout (default: home's). A worker's main row is never home's */
export function isMainOn(w: Row, server = 'home'): boolean {
  return w.isMain === true && serverIdOf(w) === server
}

/** `server`'s main checkout among `rows` (default: home's); with no workers, the same as `rows.find((w) => w.isMain)` */
export function mainCheckoutOf<T extends Row>(rows: readonly T[], server = 'home'): T | undefined {
  return rows.find((w) => isMainOn(w, server))
}

/** The tag a main checkout row shows: 'primary' (home's), 'main checkout · <name>' (a worker's); null for other rows */
export function mainTagText(w: { isMain?: boolean; server?: { name: string }; worker?: { name: string } }): string | null {
  if (!w.isMain) return null
  const name = w.server?.name ?? w.worker?.name
  return name === undefined ? 'primary' : `main checkout · ${name}`
}

/** The worker capabilities clients gate on, carried in WorkerStatus.capabilities */
export const WORKER_CLIENT_CAPS: readonly string[] = ['workerStacks', 'workerPromote']

/** Whether the row's server can do it: home's rows always (no `server`); a worker's when its status lists `capability` */
export function workerCan(
  project: { workerStatus?: Record<string, { capabilities?: string[] }> } | null | undefined,
  server: { id: string } | undefined,
  capability: string
): boolean {
  if (!server) return true
  return project?.workerStatus?.[server.id]?.capabilities?.includes(capability) === true
}
