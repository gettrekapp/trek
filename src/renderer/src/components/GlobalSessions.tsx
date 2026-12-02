import { useEffect, useState } from 'react'
import { BOT_DECISION_ID, GLOBAL_WORKTREE_ID, useAppStore } from '../store'
import { focusInGlobalPanel, focusTerminal, tabCycleStep } from '../terminals'
import { cycleTabs, drawerFlags, drawerTabs, isDrawerTab } from '../globalTabs'
import { getBackend } from '../backend'
import { useAgentCatalog } from '../agents'
import { AgentGlyph } from './AgentBits'
import { v2GlobalLabel } from '../v2/sessionChoices'
import { StatusBadge } from './StatusBadge'
import { SessionIndicator } from '../plugins/SessionIndicator'
import { DecisionIcon } from './DecisionIcon'
import { TerminalPane } from './TerminalPane'

// The key from when this was the Global Claude panel: a user's height survives the rename.
const HEIGHT_KEY = 'globalClaudeHeight'
const DEFAULT_HEIGHT = 320
const MIN_HEIGHT = 140
/** Room always left above the panel for the workspace. */
const MIN_WORKSPACE = 200

function clampHeight(height: number): number {
  return Math.max(MIN_HEIGHT, Math.min(height, window.innerHeight - MIN_WORKSPACE))
}

function storedHeight(): number {
  try {
    const value = Number(localStorage.getItem(HEIGHT_KEY))
    return value > 0 ? clampHeight(value) : DEFAULT_HEIGHT
  } catch {
    return DEFAULT_HEIGHT
  }
}

const NO_TABS: string[] = []

/** Why a read-only panel starts nothing (a server window whose server lost its MCP listener). */
const NO_MCP = "The server's MCP tools are down: no new Global sessions until they are back"

interface Props {
  /** Show the sessions there are, but start none: they would lack the tools they need */
  readOnly?: boolean
}

/**
 * Project-wide agent sessions, as tabs in a collapsible panel docked to the
 * bottom of the window. They run in the repository root with the app's MCP
 * server, so they can drive the worktree sessions. Started on first open,
 * then kept alive while collapsed.
 */
export function GlobalSessions({ readOnly = false }: Props): React.JSX.Element {
  const open = useAppStore((s) => s.globalPanelOpen)
  const view = useAppStore((s) => s.globalView)
  const order = useAppStore((s) => s.terminalOrder[GLOBAL_WORKTREE_ID] ?? NO_TABS)
  const activeId = useAppStore((s) => s.activeTerminal[GLOBAL_WORKTREE_ID])
  const terminals = useAppStore((s) => s.terminals)
  const decisions = useAppStore((s) => s.decisions)
  const botView = useAppStore((s) => s.botView)
  // Subscribed so the bar label follows the configured Global agent.
  const globalLlm = useAppStore((s) => s.project?.globalLlm)
  const llmDefault = useAppStore((s) => s.project?.llmDefault)
  // The server picks the agent, and while its link is down nothing can start or close.
  const serverDefault = useAppStore((s) => s.serverAgents?.llmDefault)
  const catalog = useAgentCatalog()
  const offline = useAppStore((s) => s.serverOffline)
  const [height, setHeight] = useState(storedHeight)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  /** The title the rename started from: a server window refuses it if the title changed meanwhile */
  const [editFrom, setEditFrom] = useState('')
  // Automations' run tabs show on the Automations page, not here: the strip, its count, its
  // auto-started first tab and the bar's attention and decisions are the normal tabs only.
  const flags = drawerFlags(order, terminals, decisions)
  const tabIds = drawerTabs(order, terminals)
  const decisionCount = flags.decisions + (decisions[BOT_DECISION_ID] ? 1 : 0)
  /** The tab the drawer shows: the active one, when it is a normal tab */
  const shownId = isDrawerTab(activeId, terminals) ? activeId : undefined
  const hasTabs = flags.count > 0
  const attention = flags.attention
  const status = attention ? 'attention' : shownId ? terminals[shownId]?.status : undefined

  // The active tab is a normal one: the one active is gone (or was a run tab), show the last tab.
  useEffect(() => {
    if (view === 'bot' || shownId !== undefined) return
    const ids = drawerTabs(order, terminals)
    const next = ids[ids.length - 1]
    if (next === undefined) return
    useAppStore.getState().setActiveTerminal(GLOBAL_WORKTREE_ID, next)
    // As selectTab: the shown tab takes focus, which clears its attention; not from the
    // Automations page's run console, where the user may be typing.
    if (open && !document.activeElement?.closest('.automation-console')) focusTerminal(next)
  }, [open, view, shownId, order, terminals])

  useEffect(() => {
    if (!open || hasTabs || view !== 'sessions' || offline || readOnly) return
    setError(null)
    const backend = getBackend()
    backend.sessions.openGlobal().catch((err) => setError(backend.errors.inline(err)))
  }, [open, hasTabs, view, offline, readOnly])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const step = tabCycleStep(e)
      if (!step || !focusInGlobalPanel()) return
      e.preventDefault()
      e.stopPropagation()
      // Within the drawer's tabs.
      const s = useAppStore.getState()
      if (s.globalView === 'bot') return
      const ids = drawerTabs(s.terminalOrder[GLOBAL_WORKTREE_ID] ?? [], s.terminals)
      const id = cycleTabs(ids, s.activeTerminal[GLOBAL_WORKTREE_ID], step)
      if (id === undefined) return
      s.setActiveTerminal(GLOBAL_WORKTREE_ID, id)
      focusTerminal(id)
    }
    // Capture phase, so the focused xterm never sees the keystroke.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const toggle = (): void => useAppStore.getState().setGlobalPanelOpen(!open)

  const newTab = (): void => {
    if (offline || readOnly) return
    const viewChanged = view !== 'sessions'
    useAppStore.getState().setGlobalView('sessions')
    if (!hasTabs && viewChanged) return // the effect above opens the first session on this change of view
    setError(null)
    const backend = getBackend()
    backend.sessions.startGlobal().catch((err) => setError(backend.errors.inline(err)))
  }

  const selectTab = (id: string): void => {
    useAppStore.getState().setGlobalView('sessions')
    useAppStore.getState().setActiveTerminal(GLOBAL_WORKTREE_ID, id)
    focusTerminal(id)
  }

  const startRename = (id: string): void => {
    if (offline) return
    setEditingId(id)
    setDraft(terminals[id]?.title ?? '')
    setEditFrom(terminals[id]?.title ?? '')
  }

  const commitRename = (): void => {
    if (editingId) {
      useAppStore.getState().renameTerminal(editingId, draft, editFrom)
    }
    setEditingId(null)
  }

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const startY = e.clientY
    const startHeight = height
    let latest = startHeight
    const onMove = (ev: MouseEvent): void => {
      latest = clampHeight(startHeight + startY - ev.clientY)
      setHeight(latest)
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('resizing-row')
      try {
        localStorage.setItem(HEIGHT_KEY, String(latest))
      } catch {
        // height just won't be remembered
      }
    }
    document.body.classList.add('resizing-row')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div className="global-sessions">
      <div className="global-panel" style={{ height, display: open ? 'flex' : 'none' }}>
        <div className="global-resize" onMouseDown={startResize} />
        <div className="global-tabs">
          {tabIds.map((id) => {
            const meta = terminals[id]
            if (!meta) return null
            const isActive = id === shownId && view !== 'bot'
            return (
              <div
                key={id}
                className={`global-tab ${isActive ? 'active' : ''} status-${meta.status} ${
                  decisions[id] ? 'has-decision' : ''
                }`}
                onClick={() => selectTab(id)}
                onDoubleClick={() => startRename(id)}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault()
                }}
                onAuxClick={(e) => {
                  if (e.button === 1 && !offline) void getBackend().sessions.close(id)
                }}
                title="Double-click to rename"
              >
                <SessionIndicator terminalId={id} status={meta.status} />
                <DecisionIcon terminalId={id} />
                {editingId === id ? (
                  <input
                    className="tab-title-input"
                    value={draft}
                    autoFocus
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename()
                      if (e.key === 'Escape') setEditingId(null)
                    }}
                    onMouseDown={(e) => e.stopPropagation()}
                  />
                ) : (
                  <>
                    <AgentGlyph llm={meta.llm} />
                    <span className="global-tab-title">{meta.title}</span>
                  </>
                )}
                <span
                  className={`session-tab-close ${offline ? 'disabled' : ''}`}
                  title={offline ? 'Server disconnected' : 'Close tab'}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (!offline) void getBackend().sessions.close(id)
                  }}
                >
                  ×
                </span>
              </div>
            )
          })}
          <button
            className="global-tab-add"
            onClick={newTab}
            disabled={offline || readOnly}
            title={offline ? 'Server disconnected' : readOnly ? NO_MCP : 'New Global tab'}
          >
            +
          </button>
        </div>
        <div className="global-terminal" style={{ display: view !== 'bot' ? undefined : 'none' }}>
          {tabIds.map((id) => (
            <TerminalPane
              key={id}
              terminalId={id}
              visible={open && view !== 'bot' && id === shownId}
              global
              readOnly={readOnly ? NO_MCP : undefined}
            />
          ))}
          {error && <div className="global-error">Couldn't start the session: {error}</div>}
        </div>
      </div>
      <div
        className={`global-bar ${open ? 'open' : ''} ${attention ? 'attention' : ''}`}
        onClick={toggle}
        title={`${open ? 'Hide' : 'Show'} the Global panel (⌘J): project-wide sessions, which control the worktrees' sessions`}
      >
        <span className="global-chevron">{open ? '▾' : '▴'}</span>
        <span className="global-title">
          Global ·{' '}
          {v2GlobalLabel({ globalLlm, llmDefault }, serverDefault, catalog)}
        </span>
        <StatusBadge status={status ?? null} />
        {decisionCount > 0 && (
          <span className="decision-icon" title={`${decisionCount} global session(s) or the project bot need a decision`}>
            ⚑
          </span>
        )}
        <span className="global-hint">
          {readOnly
            ? "the server's MCP tools are down · no new sessions"
            : hasTabs
              ? `${flags.count} ${flags.count === 1 ? 'session' : 'sessions'}`
              : botView.needsConsent
                ? 'bot: waiting for your OK'
                : botView.phase !== 'off'
                  ? `bot: ${botView.phase}`
                  : 'start a project-wide session'}
        </span>
        <span className="global-key">⌘J</span>
      </div>
    </div>
  )
}
