// The learn plugin's worktree menu entries: Learn From and Suggest improvements, each disabled ("Learning…",
// "Suggesting…") while its pass runs; a suggestion pass's end shows a notice with Review. Pure (no JSX): the
// window's menus render what `items` returns.
import type { ClientPluginHost, PluginMenuItem, PluginWorktree, WorktreeMenuSlot } from '../../../src/shared/plugins/client.ts'
import type { LearnStartResult, PassFinished, PassMode } from '../shared/types.ts'
import { finishedMessage, startMessage, suggestStartMessage, type NoticeAction } from './notice.ts'
import { learnTab } from './settingsTab.ts'

export type LearnMenu = WorktreeMenuSlot & {
  /** Re-reads which worktrees have a pass running (learn.status), then tells the subscribers */
  refresh(host: ClientPluginHost): Promise<void>
}

const TITLE = "Have an agent read this worktree's sessions and record the decisions and conventions in the project's knowledge base"
const SUGGEST_TITLE = "Have an agent read this worktree's sessions and suggest quick buttons, workflows, automations, session types and tasks"

export function createLearnMenu(deps: { show(text: string, action?: NoticeAction): void }): LearnMenu {
  // Each worktree's running passes' modes, by its id, as the last learn.status answered.
  let running = new Map<string, Set<PassMode>>()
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
    let next = new Map<string, Set<PassMode>>()
    try {
      const { running: list } = await host.request<{ running: { worktreeId: string; mode?: PassMode }[] }>('status', { projectId: host.projectId })
      for (const r of list) {
        const modes = next.get(r.worktreeId) ?? new Set<PassMode>()
        // An older server's entries have no mode: it runs Learn passes only
        modes.add(r.mode ?? 'learn')
        next.set(r.worktreeId, modes)
      }
    } catch {
      next = new Map()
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
    running = new Map()
    watching = host
    unwatch = [
      host.onEvent('changed', () => void refresh(host)),
      host.onEvent<PassFinished>('finished', (f) => {
        const text = finishedMessage(f)
        if (text)
          deps.show(text, {
            label: 'Review',
            run: () => {
              learnTab.set('suggestions')
              host.openPage('pluginSettings')
            }
          })
      }),
      host.onChanged(() => void refresh(host))
    ]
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
      const busy = running.get(worktree.id) ?? new Set<PassMode>()
      const start = (mode: PassMode): void => {
        const method = mode === 'learn' ? 'start' : 'suggest'
        void host
          .request<LearnStartResult>(method, { projectId: host.projectId, worktreeId: worktree.id })
          .then((r) => {
            deps.show(mode === 'learn' ? startMessage(r) : suggestStartMessage(r))
            if (r.started) host.focusSession(r.terminalId)
            void refresh(host)
          })
          .catch((err: unknown) => deps.show(`${mode === 'learn' ? 'Learn From' : 'Suggest improvements'} failed: ${err instanceof Error ? err.message : String(err)}`))
      }
      return [
        { label: busy.has('learn') ? 'Learning…' : 'Learn From', title: TITLE, disabled: busy.has('learn'), run: () => start('learn') },
        { label: busy.has('suggest') ? 'Suggesting…' : 'Suggest improvements', title: SUGGEST_TITLE, disabled: busy.has('suggest'), run: () => start('suggest') }
      ]
    }
  }
}
