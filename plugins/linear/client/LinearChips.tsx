// The worktree header's Linear chips: the linked issue's pull requests other than the branch's own
// (each shown in the Pull request tab), and its status and assignee, each changed from a
// dropdown of its team's states and active members. Shown while the server has a key and the
// branch links a Linear issue the key can see; read again when the window gets focus (at most once
// a minute) and after a change, which also refreshes the window's ticket chips.
import { useEffect, useRef, useState } from 'react'
import { usePluginHost, type WorktreeChipProps } from '../../../src/shared/plugins/client.ts'
import { ticketPrChips } from '../shared/prChips.ts'
import { linearTickets } from '../shared/ticket.ts'
import type { LinearIssueDetail } from '../shared/types.ts'
import { FOCUS_THROTTLE_MS } from './issues.ts'
import { LinearIcon } from './LinearIcon.tsx'
import { useLinearStore } from './store.ts'

type Which = 'state' | 'assignee'

export function LinearChips({ worktree, pullRequest, openPullRequest }: WorktreeChipProps): React.JSX.Element | null {
  const host = usePluginHost()
  const connected = useLinearStore((s) => s.connected)
  const ticketId = worktree.ticketId && linearTickets.owns(worktree.ticketId) ? worktree.ticketId : null
  const [detail, setDetail] = useState<LinearIssueDetail | null>(null)
  const [open, setOpen] = useState<Which | null>(null)
  const [busy, setBusy] = useState<Which | null>(null)
  // The ticket shown now: a change's answer for another one (the branch was relinked meanwhile) is dropped
  const current = useRef(ticketId)
  current.current = ticketId

  useEffect(() => {
    setDetail(null)
    setOpen(null)
    if (!connected || !ticketId) return
    let cancelled = false
    let last = 0
    const load = (): void => {
      last = Date.now()
      host.request<LinearIssueDetail>('issue', { id: ticketId }).then(
        (d) => {
          if (!cancelled && host.isCurrent()) setDetail(d)
        },
        // No chips until a read works (no such issue, Linear down); the next focus retries
        (err) => console.warn('Linear issue read failed', err)
      )
    }
    load()
    const onFocus = (): void => {
      if (Date.now() - last > FOCUS_THROTTLE_MS) load()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
    }
  }, [host, connected, ticketId])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (!connected || !ticketId || !detail) return null

  const change = async (which: Which, method: 'setState' | 'setAssignee', params: Record<string, unknown>): Promise<void> => {
    setOpen(null)
    setBusy(which)
    const asked = ticketId
    try {
      const next = await host.request<LinearIssueDetail>(method, { id: asked, ...params })
      if (current.current === asked && host.isCurrent()) setDetail(next)
      useLinearStore.getState().requestRefresh()
    } catch (err) {
      const title = which === 'state' ? `Couldn't change ${asked}'s status` : `Couldn't change ${asked}'s assignee`
      void host.showError(title, err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const toggle = (which: Which): void => setOpen((o) => (o === which ? null : which))
  const state = detail.state
  const assignee = detail.assignee
  // An older server's detail has no pullRequests
  const prChips = ticketPrChips(detail.pullRequests ?? [], pullRequest)

  return (
    <>
      {prChips.map((pr) => (
        <button
          key={pr.url}
          type="button"
          className={`chip chip-pr linear-pr-chip${pr.state === 'merged' || pr.state === 'closed' ? ' finished' : ''}`}
          title={`A pull request attached to ${detail.identifier}${pr.state === 'unknown' ? '' : ` (${pr.state})`}: click to show it in the Pull request tab (Ctrl/⌘-click: open in the browser) — ${pr.url}`}
          onClick={(e) => openPullRequest(pr.url, e.metaKey || e.ctrlKey)}
        >
          PR{pr.label ? ` ${pr.label}` : ''}
          {(pr.state === 'merged' || pr.state === 'closed') && <span className="chip-pr-watch"> · {pr.state}</span>}
        </button>
      ))}
      <span className="tag-chip-wrap">
        <button
          type="button"
          className={`chip linear-chip${busy === 'state' ? ' busy' : ''}`}
          title={`Linear status of ${detail.identifier}: click to change it`}
          disabled={busy !== null}
          onClick={() => toggle('state')}
        >
          <LinearIcon />
          <span className="tag-dot" style={{ color: state.color }} />
          {state.name} <span className="chip-caret">▾</span>
        </button>
        {open === 'state' && (
          <>
            <div className="detail-menu-backdrop" onClick={() => setOpen(null)} />
            <div className="tag-menu linear-menu" role="menu">
              {detail.states.map((s) => (
                <div
                  key={s.id}
                  role="menuitem"
                  className={`tag-menu-item ${s.id === state.id ? 'active' : ''}`}
                  onClick={() => (s.id === state.id ? setOpen(null) : void change('state', 'setState', { stateId: s.id }))}
                >
                  <span className="tag-dot" style={{ color: s.color }} />
                  {s.name}
                  {s.id === state.id && <span className="tag-check">✓</span>}
                </div>
              ))}
            </div>
          </>
        )}
      </span>
      <span className="tag-chip-wrap">
        <button
          type="button"
          className={`chip linear-chip${assignee ? '' : ' unassigned'}${busy === 'assignee' ? ' busy' : ''}`}
          title={`Linear assignee of ${detail.identifier}: click to change it`}
          disabled={busy !== null}
          onClick={() => toggle('assignee')}
        >
          <LinearIcon />
          {assignee?.name ?? 'Unassigned'} <span className="chip-caret">▾</span>
        </button>
        {open === 'assignee' && (
          <>
            <div className="detail-menu-backdrop" onClick={() => setOpen(null)} />
            <div className="tag-menu linear-menu" role="menu">
              <div
                role="menuitem"
                className={`tag-menu-item ${assignee ? '' : 'active'}`}
                onClick={() => (assignee ? void change('assignee', 'setAssignee', { assigneeId: null }) : setOpen(null))}
              >
                Unassigned
                {!assignee && <span className="tag-check">✓</span>}
              </div>
              {detail.members.length > 0 && <div className="detail-menu-divider" />}
              {detail.members.map((m) => (
                <div
                  key={m.id}
                  role="menuitem"
                  className={`tag-menu-item ${m.id === assignee?.id ? 'active' : ''}`}
                  onClick={() => (m.id === assignee?.id ? setOpen(null) : void change('assignee', 'setAssignee', { assigneeId: m.id }))}
                >
                  {m.name}
                  {m.id === assignee?.id && <span className="tag-check">✓</span>}
                </div>
              ))}
            </div>
          </>
        )}
      </span>
    </>
  )
}
