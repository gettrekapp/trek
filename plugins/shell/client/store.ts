// A window's shell terminals (one store per plugin host): shell.list, reloaded on shell.changed and when the plugin's
// state may have changed (a reconnect, the plugin turned on, watched again after nobody was); tabs() per place,
// stable until the list changes.
import type { ClientPluginHost, PluginTab } from '../../../src/shared/plugins/client.ts'
import type { ShellChanged, ShellStartResult, ShellTerminal } from '../shared/terminals.ts'

type HostPart = Pick<ClientPluginHost, 'projectId' | 'request' | 'onEvent' | 'onChanged'>

export interface ShellClientStore {
  /** Resolves once the latest reload is done */
  ready(): Promise<void>
  /** The same object until that terminal changes */
  get(id: string): ShellTerminal | undefined
  /** null: the Global panel's. The same array until the list changes. */
  tabs(worktreeId: string | null): readonly PluginTab[]
  subscribe(listener: () => void): () => void
  /** shell.open; resolves with the new terminal's id */
  open(worktreeId: string | null): Promise<string>
  /**
   * shell.start: a fresh shell for a stopped or exited terminal. `auto` (its tab shown while stopped) never loads an
   * unloaded worktree: it resolves 'unloaded' then, the terminal still stopped. Otherwise it resolves undefined.
   */
  start(id: string, options?: { cols?: number; rows?: number; auto?: boolean }): Promise<'unloaded' | undefined>
  close(id: string): Promise<void>
  rename(id: string, title: string): Promise<void>
}

export function createShellClientStore(host: HostPart): ShellClientStore {
  let list: ShellTerminal[] = []
  const tabsByPlace = new Map<string, readonly PluginTab[]>()
  const listeners = new Set<() => void>()
  /** Every listener left (a window's rows stop watching while the plugin is off); the next subscribe reloads */
  let unwatched = false
  const set = (next: ShellTerminal[]): void => {
    list = next
    tabsByPlace.clear()
    for (const l of listeners) l()
  }
  // Only the latest answer applies: a list that answers after a later list or a local change (open, start, close,
  // rename) would undo it.
  let generation = 0
  let pending: Promise<void> = Promise.resolve()
  const reload = (): Promise<void> => {
    const mine = ++generation
    pending = host.request<{ terminals: ShellTerminal[] }>('list', { projectId: host.projectId }).then(
      (r) => {
        if (mine === generation) set(r.terminals)
      },
      (err: unknown) => {
        // The plugin off in the project (BAD_REQUEST): no tabs. Anything else (offline, a timeout): keep what we had.
        if (mine === generation && (err as { code?: unknown } | null)?.code === 'BAD_REQUEST') set([])
      }
    )
    return pending
  }
  /** A local change: newer than any list still on its way */
  const change = (next: ShellTerminal[]): void => {
    generation++
    set(next)
  }
  host.onEvent<ShellChanged>('changed', (data) => {
    if (!data?.projectId || data.projectId === host.projectId) void reload()
  })
  host.onChanged(() => void reload())
  void reload()

  const params = (more: Record<string, unknown>): Record<string, unknown> => ({ projectId: host.projectId, ...more })
  const replace = (next: ShellTerminal): void => change(list.map((t) => (t.id === next.id ? next : t)))
  return {
    ready: () => pending,
    get: (id) => list.find((t) => t.id === id),
    tabs: (worktreeId) => {
      const key = worktreeId ?? ''
      let tabs = tabsByPlace.get(key)
      if (!tabs) {
        tabs = list
          .filter((t) => t.worktreeId === worktreeId)
          .map((t) => ({ key: t.id, title: t.title, glyph: '>_', ...(t.status === 'exited' ? { exited: true } : {}) }))
        tabsByPlace.set(key, tabs)
      }
      return tabs
    },
    subscribe: (listener) => {
      // Watched again after nobody was (the plugin turned off in the project and back on: no event says so, and its
      // shells were stopped meanwhile): the list may be stale.
      if (unwatched) {
        unwatched = false
        void reload()
      }
      listeners.add(listener)
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) unwatched = true
      }
    },
    open: async (worktreeId) => {
      const opened = await host.request<ShellTerminal>('open', params({ worktreeId }))
      change([...list.filter((t) => t.id !== opened.id), opened])
      return opened.id
    },
    start: async (id, { cols, rows, auto } = {}) => {
      const { reason, ...terminal } = await host.request<ShellStartResult>('start', params({ id, ...(cols && rows ? { cols, rows } : {}), ...(auto ? { auto } : {}) }))
      replace(terminal)
      return reason
    },
    close: async (id) => {
      await host.request('close', params({ id }))
      change(list.filter((t) => t.id !== id))
    },
    rename: async (id, title) => {
      replace(await host.request<ShellTerminal>('rename', params({ id, title })))
    }
  }
}

const stores = new WeakMap<object, ShellClientStore>()
/** The host's store, made on first use */
export function shellStore(host: ClientPluginHost): ShellClientStore {
  let store = stores.get(host)
  if (!store) stores.set(host, (store = createShellClientStore(host)))
  return store
}
