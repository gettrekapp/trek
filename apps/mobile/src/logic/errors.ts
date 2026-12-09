// A failed request's words for the screen. Pure (hooks.ts re-exports errorMessage).

/** What a refused call on a worker server's worktree or session says (the desktop's words). */
export const WORKER_REFUSAL_TEXT = 'Not available on worker servers yet'

/** A call the home server refused because it names a worker's worktree or session (`details.reason: 'worker'`). */
function isWorkerRefusal(err: unknown): boolean {
  const details = err && typeof err === 'object' ? (err as { details?: unknown }).details : undefined
  return !!details && typeof details === 'object' && (details as { reason?: unknown }).reason === 'worker'
}

/** The server's error message, as the server worded it; a worker refusal in the app's words. */
export function errorMessage(err: unknown): string {
  if (isWorkerRefusal(err)) return WORKER_REFUSAL_TEXT
  return err instanceof Error ? err.message : String(err)
}
