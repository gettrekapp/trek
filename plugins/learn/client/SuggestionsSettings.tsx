// Settings → Plugins → Learn → Suggestions: the project's suggestions by status and target; open one to read why
// and its evidence, edit its draft, Accept (Trek adds it), Dismiss or Restore. A workflow suggestion was saved (off)
// when it was made: it opens on the Workflows page instead of Accept.
import { useEffect, useState } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { SUGGESTION_TARGETS, TARGET_NAMES, type EditableTarget, type Suggestion, type SuggestionStatus, type SuggestionTarget } from '../shared/suggestions.ts'
import { appliedLink, draftFields, draftForm, formDraft, FORM_FIELDS, type DraftForm } from './suggestionView.ts'

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

export function SuggestionsSettings(): React.JSX.Element {
  const host = usePluginHost()
  const [list, setList] = useState<Suggestion[]>([])
  const [status, setStatus] = useState<'' | SuggestionStatus>('open')
  const [target, setTarget] = useState<'' | SuggestionTarget>('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [form, setForm] = useState<DraftForm | null>(null)
  // The action in flight (its method), if any: every action button waits while one runs
  const [busy, setBusy] = useState<string | null>(null)
  // An action's failure (the server's own words), kept apart from the list's: a reload doesn't clear it.
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    let live = true
    // Only the latest load's answer counts.
    let seq = 0
    const load = (): void => {
      const mine = ++seq
      host
        .request<{ suggestions: Suggestion[] }>('suggestions', { projectId: host.projectId, ...(status ? { status } : {}), ...(target ? { target } : {}) })
        .then((r) => {
          if (!live || mine !== seq || !host.isCurrent()) return
          setList(r.suggestions)
          setLoadError('')
        })
        .catch((err: unknown) => {
          if (live && mine === seq && host.isCurrent()) setLoadError(`Couldn't read the suggestions: ${message(err)}`)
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
  }, [host, status, target])

  // The open suggestion as the latest list has it (it may have moved out of the filter: keep the last one seen)
  const [lastOpen, setLastOpen] = useState<Suggestion | null>(null)
  const open = list.find((s) => s.id === openId) ?? (lastOpen?.id === openId ? lastOpen : null)
  useEffect(() => {
    if (open) setLastOpen(open)
  }, [open])

  const show = (id: string | null): void => {
    setOpenId(id)
    setForm(null)
    setError('')
  }

  const act = async (what: string, method: string, s: Suggestion, extra: Record<string, unknown> = {}): Promise<void> => {
    if (busy !== null) return
    setBusy(method)
    setError('')
    try {
      const updated = await host.request<Suggestion>(method, { projectId: host.projectId, id: s.id, ...extra })
      if (!host.isCurrent()) return
      setLastOpen(updated)
      // Patch the list now, so the old status's buttons don't come back before the `changed` reload
      setList((l) => l.map((x) => (x.id === updated.id ? updated : x)))
      setForm(null)
    } catch (err) {
      // The suggestion stays as it was; say why in the server's words (e.g. already accepted, or settings changed meanwhile)
      if (host.isCurrent()) setError(`Couldn't ${what}: ${message(err)}`)
    } finally {
      if (host.isCurrent()) setBusy(null)
    }
  }

  const link = open ? appliedLink(open) : null

  return (
    <div className="learn-suggestions">
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-desc">
            Suggest improvements on a worktree&apos;s menu adds more. Accept adds a suggestion to the project; automations are added off, workflows are saved off.
          </span>
          {loadError && <span className="settings-desc settings-warn">{loadError}</span>}
          {error && <span className="settings-desc settings-warn">{error}</span>}
        </span>
      </div>
      {open ? (
        <div className="learn-entry">
          <div className="settings-name">
            [{cap(TARGET_NAMES[open.target][0])}] {open.title}
            {open.status !== 'open' ? ` (${open.status})` : ''}
          </div>
          <div className="settings-desc learn-why">{open.why}</div>
          {open.evidence.length > 0 && (
            <ul className="learn-evidence">
              {open.evidence.map((e, i) => (
                <li key={i} className="settings-desc">
                  {e.title}: “{e.excerpt}”
                </li>
              ))}
            </ul>
          )}
          {form && open.target !== 'workflow' ? (
            FORM_FIELDS[open.target].map((f) =>
              f.key === 'list' ? (
                <select key={f.key} className="settings-select" aria-label={f.label} value={form.list} onChange={(e) => setForm({ ...form, list: e.target.value })}>
                  <option value="worktree">Worktree tabs</option>
                  <option value="global">Global tabs</option>
                </select>
              ) : f.long ? (
                <textarea
                  key={f.key}
                  className="settings-select"
                  aria-label={f.label}
                  placeholder={f.label}
                  rows={6}
                  value={form[f.key]}
                  onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                />
              ) : (
                <input key={f.key} className="settings-select" aria-label={f.label} placeholder={f.label} value={form[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
              )
            )
          ) : (
            <dl className="learn-draft">
              {draftFields(open).map((f) => (
                <div key={f.label}>
                  <dt className="settings-desc">{f.label}</dt>
                  <dd className={f.mono ? 'learn-mono' : undefined}>{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
          <div className="learn-entry-actions">
            {open.status === 'open' && !form && open.target === 'workflow' && (
              <button className="btn btn-accent" onClick={() => host.openPage('workflows')}>
                Open on Workflows page
              </button>
            )}
            {open.status === 'open' && !form && open.target !== 'workflow' && (
              <>
                <button className="btn btn-accent" disabled={busy !== null} onClick={() => void act('accept it', 'accept', open)}>
                  {busy === 'accept' ? 'Working…' : 'Accept'}
                </button>
                <button className="btn btn-ghost" disabled={busy !== null} onClick={() => setForm(draftForm(open.target as EditableTarget, open.draft as never))}>
                  Edit
                </button>
              </>
            )}
            {open.status === 'open' && !form && (
              <button className="btn btn-ghost" disabled={busy !== null} onClick={() => void act('dismiss it', 'dismiss', open)}>
                {busy === 'dismiss' ? 'Working…' : 'Dismiss'}
              </button>
            )}
            {form && open.target !== 'workflow' && (
              <>
                <button className="btn btn-accent" disabled={busy !== null} onClick={() => void act('save it', 'updateSuggestion', open, { draft: formDraft(open.target as EditableTarget, form) })}>
                  {busy === 'updateSuggestion' ? 'Saving…' : 'Save'}
                </button>
                <button className="btn btn-ghost" disabled={busy !== null} onClick={() => setForm(null)}>
                  Cancel
                </button>
              </>
            )}
            {open.status === 'dismissed' && (
              <button className="btn btn-ghost" disabled={busy !== null} onClick={() => void act('restore it', 'restore', open)}>
                {busy === 'restore' ? 'Working…' : 'Restore'}
              </button>
            )}
            {link &&
              (link.page ? (
                <button className="btn btn-ghost" onClick={() => host.openPage(link.page!)}>
                  {link.text}
                </button>
              ) : (
                <span className="settings-desc">{link.text}</span>
              ))}
            <button className="btn btn-ghost" onClick={() => show(null)}>
              Back
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="learn-filters">
            <select className="settings-select" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value as '' | SuggestionStatus)}>
              <option value="open">Open</option>
              <option value="accepted">Accepted</option>
              <option value="dismissed">Dismissed</option>
              <option value="">All</option>
            </select>
            <select className="settings-select" aria-label="Kind" value={target} onChange={(e) => setTarget(e.target.value as '' | SuggestionTarget)}>
              <option value="">All kinds</option>
              {SUGGESTION_TARGETS.map((t) => (
                <option key={t} value={t}>
                  {cap(TARGET_NAMES[t][1])}
                </option>
              ))}
            </select>
          </div>
          {list.length === 0 && !loadError && <div className="settings-desc">No suggestions here.</div>}
          <ul className="learn-list">
            {list.map((s) => (
              <li
                key={s.id}
                className="settings-row"
                role="button"
                tabIndex={0}
                onClick={() => show(s.id)}
                onKeyDown={(ev) => {
                  if (ev.key !== 'Enter' && ev.key !== ' ') return
                  ev.preventDefault()
                  show(s.id)
                }}
              >
                <span className="settings-label">
                  <span className="settings-name">
                    [{cap(TARGET_NAMES[s.target][0])}] {s.title}
                  </span>
                  <span className="settings-desc">
                    {s.source.branch} · {s.createdAt.slice(0, 10)}
                    {s.status !== 'open' ? ` · ${s.status}` : ''}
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
