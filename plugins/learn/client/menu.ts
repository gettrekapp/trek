// The learn plugin's worktree menu entry: Learn From, or Learning… (disabled) while the worktree's
// pass runs. Pure (no JSX): the window's menus render what `items` returns.
import type { ClientPluginHost, PluginMenuItem, PluginWorktree, WorktreeMenuSlot } from '../../../src/shared/plugins/client.ts'
import type { LearnStartResult } from '../shared/types.ts'
import { startMessage } from './notice.ts'

export type LearnMenu = WorktreeMenuSlot & {
  /** Re-reads which worktrees have a pass running (learn.status), then tells the subscribers */
  refresh(host: ClientPluginHost): Promise<void>
}

const TITLE = "Have an agent read this worktree's sessions and record the decisions and conventions in the project's knowledge base"

export function createLearnMenu(deps: { show(text: string): void }): LearnMenu {
  // The worktrees with a pass running, by id, as the last learn.status answered.
  let running = new Set<string>()
  // The host whose events refresh `running`, and their unsubscribes.
  let watching: ClientPluginHost | undefined
  // The host the latest items() was given: the first subscribe watches it
  let known: ClientPluginHost | undefined
  let unwatch: (() => void)[] = []
  // Only the latest refresh's answer counts.
  let seq = 0
  const listeners = new Set<() => void>()
  const emit = (): void => listeners.forEach((l) => l())

  const refresh = async (host: ClientPluginHost): Promise<void> => {
    const mine = ++seq
    let next: Set<string>
    try {
      const { running: list } = await host.request<{ running: { worktreeId: string }[] }>('status', { projectId: host.projectId })
      next = new Set(list.map((r) => r.worktreeId))
    } catch {
      next = new Set()
    }
    if (mine !== seq) return
    running = next
    emit()
  }

  const stopWatching = (): void => {
    for (const off of unwatch) off()
    unwatch = []
    watching = undefined
    seq++
  }

  // Subscribes once per host, only while someone listens (from subscribe, and from items() then); a new
  // host (the window moved to another server or project) takes the old one's place, its state forgotten.
  const watch = (host: ClientPluginHost): void => {
    if (watching === host) return
    stopWatching()
    running = new Set()
    watching = host
    unwatch = [host.onEvent('changed', () => void refresh(host)), host.onChanged(() => void refresh(host))]
    void refresh(host)
  }

  return {
    refresh,
    subscribe(listener) {
      // A Set would merge a listener subscribed twice: wrap each subscription.
      const entry = (): void => listener()
      listeners.add(entry)
      // A menu mounting reads items() first (useSyncExternalStore), then subscribes: watch that host
      if (known) watch(known)
      return () => {
        listeners.delete(entry)
        // The last listener gone (the plugin switched off, the window's menus unmounted): stop watching.
        if (listeners.size === 0) stopWatching()
      }
    },
    items(host, worktree: PluginWorktree): PluginMenuItem[] {
      known = host
      // No listener (the sidebar's right-click only counts the items): don't start watching
      if (listeners.size > 0) watch(host)
      if (!worktree.id || worktree.missing) return []
      const busy = running.has(worktree.id)
      return [
        {
          label: busy ? 'Learning…' : 'Learn From',
          title: TITLE,
          disabled: busy,
          run: () => {
            void host
              .request<LearnStartResult>('start', { projectId: host.projectId, worktreeId: worktree.id })
              .then((r) => {
                deps.show(startMessage(r))
                if (r.started) host.focusSession(r.terminalId)
                void refresh(host)
              })
              .catch((err: unknown) => deps.show(`Learn From failed: ${err instanceof Error ? err.message : String(err)}`))
          }
        }
      ]
    }
  }
}
