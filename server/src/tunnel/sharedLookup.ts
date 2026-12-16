// server/src/tunnel/sharedLookup.ts — one allow-list lookup shared by a page's burst of tunnels (remote stack port
// forwarding): a browser opens several connections at once, and each would otherwise run `docker ps`. Callers with
// the same key share the lookup in flight, and its answer (a refusal or a failure too) for `ttlMs` after it settles.

export interface SharedLookupOptions {
  ttlMs?: number
  now?: () => number
}

export function sharedLookup<T>(lookup: (key: string) => Promise<T>, { ttlMs = 2000, now = Date.now }: SharedLookupOptions = {}): (key: string) => Promise<T> {
  /** `expires` is unset while the lookup is in flight */
  const entries = new Map<string, { promise: Promise<T>; expires?: number }>()
  return (key) => {
    const at = now()
    for (const [k, e] of entries) if (e.expires !== undefined && e.expires <= at) entries.delete(k)
    const hit = entries.get(key)
    if (hit) return hit.promise
    const entry: { promise: Promise<T>; expires?: number } = { promise: Promise.resolve().then(() => lookup(key)) }
    const settle = (): void => {
      entry.expires = now() + ttlMs
    }
    entry.promise.then(settle, settle)
    entries.set(key, entry)
    return entry.promise
  }
}
