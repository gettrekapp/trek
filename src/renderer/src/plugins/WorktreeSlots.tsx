// The plugins' worktree slots in a project window (plugins E3): the Run menu's entries and their
// panels, the header chips, the sidebar badges, the hover card's rows, the Settings tabs and the
// column beside the terminal (S1b-1). Each
// plugin component in its host and error boundary (PluginScope); the rules are slots.ts's.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PluginWorktree } from '../../../shared/plugins/client.ts'
import { PluginScope, usePluginEntries, type PluginEntry } from './PluginHost'
import { pluginActive } from './presence'
import { menuItems, panelEntries, pluginSlotId, subscribeAll, WORKTREE_MENU, type PluginMenuEntry, type PluginPanel } from './slots'
import { clampWidth, pickSideSlot, sideStore, type SideState } from './sideColumn'

type WorktreeSlot = 'worktreePanel' | 'worktreeChip' | 'sidebarBadge' | 'hoverRow' | 'repoSettings' | 'worktreeSide' | 'worktreeMenu'

/** The active plugins that fill a slot, in built-in order. */
export function useSlotEntries(name: WorktreeSlot): PluginEntry[] {
  const entries = usePluginEntries()
  return useMemo(() => entries.filter((e) => pluginActive(e.status) && !!e.plugin.slots?.[name]), [entries, name])
}

/** The worktree's Run-menu entries from the plugins, kept current with each plugin's own state. */
export function usePluginPanels(worktree: PluginWorktree | undefined): PluginPanel[] {
  const sources = useSlotEntries('worktreePanel')
  const subscribe = useMemo(() => (listener: () => void) => subscribeAll(sources, listener), [sources])
  const key = useSyncExternalStore(subscribe, () => JSON.stringify(panelEntries(sources, worktree)))
  return useMemo(() => JSON.parse(key) as PluginPanel[], [key])
}

/** Reads the menu items for a snapshot without warning: the real read below warns once */
const silent = (): void => {}

/** The plugins' entries in the worktree's menus (learn plugin), kept current with each plugin's state. */
export function usePluginMenuItems(worktree: PluginWorktree | undefined): PluginMenuEntry[] {
  const sources = useSlotEntries('worktreeMenu')
  const subscribe = useMemo(() => (listener: () => void) => subscribeAll(sources, listener, undefined, WORKTREE_MENU), [sources])
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(menuItems(sources, worktree, silent).map(({ run: _run, ...rest }) => rest)))
  // run() can't be serialised: re-read the items for their run functions when the snapshot changes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => menuItems(sources, worktree), [snapshot, sources, worktree])
}

/** Each shown entry's panel, mounted while its entry shows; visible while it is the open one. */
export function PluginPanels({ worktree, panels, open }: { worktree: PluginWorktree; panels: readonly PluginPanel[]; open: string }): React.JSX.Element {
  const sources = useSlotEntries('worktreePanel')
  return (
    <>
      {panels.map((panel) => {
        const entry = sources.find((s) => s.plugin.manifest.id === panel.pluginId)
        if (!entry) return null
        const Panel = entry.plugin.slots!.worktreePanel!.Component
        return (
          <PluginScope key={entry.key} entry={entry}>
            <Panel worktree={worktree} visible={open === panel.panelId} />
          </PluginScope>
        )
      })}
    </>
  )
}

/** A worktree slot's components from every active plugin that fills it, in built-in order. */
export function PluginWorktreeSlot({
  name,
  worktree,
  openPanel,
  pullRequest,
  openPullRequest
}: {
  name: 'worktreeChip' | 'sidebarBadge' | 'hoverRow'
  worktree: PluginWorktree
  /** worktreeChip only: opens the plugin's panel (its `plugin:<id>`) */
  openPanel?: (panelId: `plugin:${string}`) => void
  /** worktreeChip only: the branch's linked pull request */
  pullRequest?: string
  /** worktreeChip only: shows a pull request in the Pull request tab (or the browser) */
  openPullRequest?: (url: string, inBrowser?: boolean) => void
}): React.JSX.Element {
  const entries = useSlotEntries(name)
  return (
    <>
      {entries.map((e) => {
        if (name === 'worktreeChip')
          return <PluginChip key={e.key} entry={e} worktree={worktree} openPanel={openPanel} pullRequest={pullRequest} openPullRequest={openPullRequest} />
        const Slot = e.plugin.slots![name]!
        return (
          <PluginScope key={e.key} entry={e}>
            <Slot worktree={worktree} />
          </PluginScope>
        )
      })}
    </>
  )
}

/** A plugin's worktree chip; it alone re-renders when its side column opens or closes. */
function PluginChip({
  entry,
  worktree,
  openPanel,
  pullRequest,
  openPullRequest
}: {
  entry: PluginEntry
  worktree: PluginWorktree
  openPanel?: (panelId: `plugin:${string}`) => void
  pullRequest?: string
  openPullRequest?: (url: string, inBrowser?: boolean) => void
}): React.JSX.Element {
  useSyncExternalStore(sides.subscribe, sides.version)
  const Chip = entry.plugin.slots!.worktreeChip!
  const side = sideOf(entry)
  return (
    <PluginScope entry={entry}>
      <Chip
        worktree={worktree}
        openPanel={() => openPanel?.(pluginSlotId(entry.plugin.manifest.id))}
        toggleSide={() => side?.toggle()}
        sideOpen={side?.read().open ?? false}
        {...(pullRequest ? { pullRequest } : {})}
        openPullRequest={(url, inBrowser) => (openPullRequest ? openPullRequest(url, inBrowser) : void window.open(url))}
      />
    </PluginScope>
  )
}

/** The window's storage for the side columns; an unreachable localStorage reads as the defaults (sideState catches). */
const sides = sideStore(
  {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value)
  },
  // Another window of the app opening, closing or resizing a column.
  (onKey) => {
    const onStorage = (e: StorageEvent): void => onKey(e.key)
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }
)

/** Arrow keys on the handle move it this far (Shift: KEY_STEP_BIG) */
const KEY_STEP = 16
const KEY_STEP_BIG = 64

/** A plugin's side column state in its project, or undefined for a plugin without one */
function sideOf(entry: PluginEntry): SideState | undefined {
  const slot = entry.plugin.slots?.worktreeSide
  return slot && sides.state(entry.plugin.manifest.id, entry.host.projectId, slot)
}

/** The plugin whose column shows beside the worktree's terminal: the first active one whose column is open. */
export function useWorktreeSide(): PluginEntry | undefined {
  const entries = useSlotEntries('worktreeSide')
  useSyncExternalStore(sides.subscribe, sides.version)
  return pickSideSlot(entries, (e) => sideOf(e)?.read().open ?? false)
}

/** The open side column beside the worktree's terminal (`.detail-body`'s second child), with a drag handle on its left edge. */
export function PluginWorktreeSide({ worktree }: { worktree: PluginWorktree }): React.JSX.Element | null {
  const entry = useWorktreeSide()
  // The width while dragging; the stored one otherwise.
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  // A drag's listeners and body class, taken down if the column goes mid-drag.
  const endDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => endDrag.current?.(), [])
  if (!entry) return null
  const slot = entry.plugin.slots!.worktreeSide!
  const state = sideOf(entry)!
  const width = dragWidth ?? state.read().width
  const Component = slot.Component

  /** The `.detail-body` row's width (the handle's aside's parent) */
  const rowWidthOf = (handle: HTMLElement): number => handle.parentElement?.parentElement?.getBoundingClientRect().width ?? Infinity

  const startResize = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    endDrag.current?.()
    const handle = e.currentTarget
    const rowWidth = (): number => rowWidthOf(handle)
    const startX = e.clientX
    const startWidth = width
    const startRow = rowWidth()
    let latest = startWidth
    const onMove = (ev: MouseEvent): void => {
      latest = clampWidth(startWidth + startX - ev.clientX, slot, startRow)
      setDragWidth(latest)
    }
    const cleanup = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('resizing-col')
      endDrag.current = null
    }
    const onUp = (): void => {
      cleanup()
      const final = clampWidth(latest, slot, rowWidth())
      if (final !== startWidth) state.setWidth(final)
      setDragWidth(null)
    }
    endDrag.current = cleanup
    document.body.classList.add('resizing-col')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const step = (e.shiftKey ? KEY_STEP_BIG : KEY_STEP) * (e.key === 'ArrowLeft' ? 1 : -1)
    const next = clampWidth(width + step, slot, rowWidthOf(e.currentTarget))
    if (next !== width) state.setWidth(next)
  }

  return (
    <aside className="worktree-side" style={{ width }} aria-label={slot.title}>
      <div
        className="side-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${slot.title}`}
        aria-valuenow={Math.round(width)}
        aria-valuemin={slot.minWidth}
        aria-valuemax={slot.maxWidth}
        tabIndex={0}
        title={`Resize ${slot.title}`}
        onMouseDown={startResize}
        onKeyDown={onKeyDown}
      />
      <div className="worktree-side-body">
        <PluginScope key={entry.key} entry={entry}>
          <Component worktree={worktree} />
        </PluginScope>
      </div>
    </aside>
  )
}

/** A plugin's Settings tab: its id (`plugin:<id>`), label and entry. */
export interface PluginSettingsTab {
  id: `plugin:${string}`
  label: string
  entry: PluginEntry
}

/** The active plugins' repository settings tabs, in built-in order. */
export function usePluginSettingsTabs(): PluginSettingsTab[] {
  const entries = useSlotEntries('repoSettings')
  return useMemo(() => entries.map((e) => ({ id: pluginSlotId(e.plugin.manifest.id), label: e.plugin.slots!.repoSettings!.title, entry: e })), [entries])
}

/** A plugin's settings tab body for the repository chosen in Settings. */
export function PluginRepoSettings({ tab, repoId }: { tab: PluginSettingsTab; repoId: string | undefined }): React.JSX.Element | null {
  const repos = useSyncExternalStore(tab.entry.host.onReposChanged, tab.entry.host.repos)
  const repo = repos.find((r) => r.id === repoId)
  if (!repo) return <div className="settings-desc">Choose a repository</div>
  const Component = tab.entry.plugin.slots!.repoSettings!.Component
  return (
    <PluginScope entry={tab.entry}>
      <Component repo={repo} />
    </PluginScope>
  )
}
