// Settings → Plugins → Learn: the project's knowledge base: filter, search, open, edit, delete.
import { useEffect, useRef, useState } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import type { KnowledgeEntry, KnowledgeKind } from '../shared/types.ts'

type Draft = Pick<KnowledgeEntry, 'kind' | 'title' | 'body' | 'status'> & { tags: string; paths: string }
const toDraft = (e: KnowledgeEntry): Draft => ({ kind: e.kind, title: e.title, body: e.body, status: e.status, tags: e.tags.join(', '), paths: e.paths.join('\n') })
const list = (s: string, sep: RegExp): string[] =>
  s
    .split(sep)
    .map((x) => x.trim())
    .filter(Boolean)
/** How long the search waits for typing to pause */
const SEARCH_DEBOUNCE_MS = 200

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function KnowledgeSettings(): React.JSX.Element {
  const host = usePluginHost()
  const [entries, setEntries] = useState<KnowledgeEntry[]>([])
  const [kind, setKind] = useState<'' | KnowledgeKind>('')
  const [query, setQuery] = useState('')
  // The query the list was asked for: `query` once typing pauses.
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<KnowledgeEntry | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  // A save's or delete's failure, kept apart from the list's: a reload doesn't clear it.
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  // The open entry's id, for a reload to tell whether it is still there.
  const openId = useRef<string | null>(null)
  openId.current = open?.id ?? null

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [query])

  useEffect(() => {
    let live = true
    // Only the latest load's answer counts.
    let seq = 0
    const load = (): void => {
      const mine = ++seq
      host
        .request<{ entries: KnowledgeEntry[] }>('list', { projectId: host.projectId, ...(search ? { query: search } : {}), ...(kind ? { kind } : {}) })
        .then((r) => {
          if (!live || mine !== seq || !host.isCurrent()) return
          setEntries(r.entries)
          setLoadError('')
          // The open entry was deleted (here or elsewhere): close its editor. A filtered list may
          // just leave it out, so ask for it; only "not found" closes (a failed read keeps the draft).
          const openNow = openId.current
          if (!openNow || r.entries.some((e) => e.id === openNow)) return
          host.request('get', { projectId: host.projectId, id: openNow }).catch((err: unknown) => {
            if (!live || !host.isCurrent() || openId.current !== openNow) return
            if ((err as { code?: unknown } | null)?.code !== 'NOT_FOUND') return
            setOpen(null)
            setDraft(null)
          })
        })
        .catch((err: unknown) => {
          if (live && mine === seq && host.isCurrent()) setLoadError(`Couldn't read the knowledge base: ${message(err)}`)
        })
    }
    load()
    const offEvent = host.onEvent('changed', load)
    const offChanged = host.onChanged(load)
    return () => {
      live = false
      offEvent()
      offChanged()
    }
  }, [host, kind, search])

  const close = (): void => {
    setOpen(null)
    setDraft(null)
  }

  const save = async (): Promise<void> => {
    if (!open || !draft || busy) return
    setBusy(true)
    setError('')
    try {
      await host.request('save', {
        projectId: host.projectId,
        entry: { id: open.id, kind: draft.kind, title: draft.title, body: draft.body, status: draft.status, tags: list(draft.tags, /,/), paths: list(draft.paths, /\n/) }
      })
      if (host.isCurrent()) close()
    } catch (err) {
      if (host.isCurrent()) setError(`Couldn't save: ${message(err)}`)
    } finally {
      if (host.isCurrent()) setBusy(false)
    }
  }

  const remove = async (e: KnowledgeEntry): Promise<void> => {
    if (busy) return
    if (!(await host.confirm({ title: 'Delete this entry?', message: e.title, detail: "Agents won't find it any more.", confirmLabel: 'Delete' }))) return
    setBusy(true)
    setError('')
    try {
      await host.request('delete', { projectId: host.projectId, id: e.id })
      if (host.isCurrent()) close()
    } catch (err) {
      if (host.isCurrent()) setError(`Couldn't delete: ${message(err)}`)
    } finally {
      if (host.isCurrent()) setBusy(false)
    }
  }

  return (
    <div className="learn-settings">
      <h3>Learn</h3>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Knowledge base</span>
          <span className="settings-desc">
            {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
            {query.trim() || kind ? ' found' : ''}. Learn From on a worktree&apos;s menu adds more; agents read them with search_knowledge.
          </span>
          {loadError && <span className="settings-desc settings-warn">{loadError}</span>}
          {error && <span className="settings-desc settings-warn">{error}</span>}
        </span>
      </div>
      {open && draft ? (
        <div className="learn-entry">
          <input className="settings-select" aria-label="Title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          <div className="learn-entry-row">
            <select className="settings-select" aria-label="Kind" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as KnowledgeKind })}>
              <option value="decision">Decision</option>
              <option value="convention">Convention</option>
            </select>
            <select
              className="settings-select"
              aria-label="Status"
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value as KnowledgeEntry['status'] })}
            >
              <option value="active">Active</option>
              <option value="superseded">Superseded</option>
            </select>
          </div>
          <textarea className="settings-select" aria-label="Body" rows={10} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          <input
            className="settings-select"
            aria-label="Tags"
            placeholder="tags, comma separated"
            value={draft.tags}
            onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
          />
          <textarea
            className="settings-select"
            aria-label="Paths"
            rows={3}
            placeholder="paths, one per line"
            value={draft.paths}
            onChange={(e) => setDraft({ ...draft, paths: e.target.value })}
          />
          <div className="settings-desc">
            Learned from: {open.sources.length ? [...new Set(open.sources.map((s) => s.branch))].join(', ') : 'edited by hand'}
          </div>
          <div className="learn-entry-actions">
            <button className="btn btn-accent" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button className="btn btn-ghost" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="btn btn-ghost danger-button" disabled={busy} onClick={() => void remove(open)}>
              Delete
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="learn-filters">
            <input className="settings-select" aria-label="Search the knowledge base" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select className="settings-select" aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as '' | KnowledgeKind)}>
              <option value="">All kinds</option>
              <option value="decision">Decisions</option>
              <option value="convention">Conventions</option>
            </select>
          </div>
          <ul className="learn-list">
            {entries.map((e) => (
              <li
                key={e.id}
                className={`settings-row ${e.status === 'superseded' ? 'learn-superseded' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  setOpen(e)
                  setDraft(toDraft(e))
                }}
                onKeyDown={(ev) => {
                  if (ev.key !== 'Enter' && ev.key !== ' ') return
                  ev.preventDefault()
                  setOpen(e)
                  setDraft(toDraft(e))
                }}
              >
                <span className="settings-label">
                  <span className="settings-name">
                    [{e.kind === 'decision' ? 'Decision' : 'Convention'}] {e.title}
                    {e.status === 'superseded' ? ' (superseded)' : ''}
                  </span>
                  <span className="settings-desc">
                    {e.tags.length ? `${e.tags.join(', ')} · ` : ''}
                    {e.updatedAt.slice(0, 10)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
