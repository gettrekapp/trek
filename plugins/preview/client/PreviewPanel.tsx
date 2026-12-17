// The Preview panel (hosted previews P3): in a worktree's Run menu. The branch's public URL (Open,
// Copy), Deploy / Redeploy, Delete (asks first), the last build's log (followed every 2 s while
// building), the last deploy's time and snapshot size, and the branch's env lines. Before the first
// deploy it asks for what's missing: the Trek Cloud account, or the compose service and port.
import { useEffect, useMemo, useRef, useState } from 'react'
import { usePluginHost, usePluginRepos, type WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'
import type { PreviewLogLine, PreviewServiceInfo } from '../shared/types.ts'
import { previewApi } from './api.ts'
import { appendLog, branchEnvText, branchKey, deployBlocker, errorText, firstPortOf, formatAgo, formatBytes, hostOf, openUrl, patched, safeUrl } from './model.ts'
import { refreshRecords, refreshStatus } from './poll.ts'
import { usePreviewStore } from './store.ts'

const FOLLOW_MS = 2000
/** The server's log page (service.ts LOG_PAGE): a full page means there may be more */
const LOG_PAGE = 1000
/** The most pages one read follows */
const MAX_PAGES = 10

export function PreviewPanel({ worktree, visible }: WorktreeSlotProps & { visible: boolean }): React.JSX.Element {
  const host = usePluginHost()
  const repos = usePluginRepos()
  const { SettingText } = host.components
  const branch = worktree.branch
  const key = branch ? branchKey(worktree.repoId, branch) : ''
  const repo = repos.find((r) => r.id === worktree.repoId)
  const record = usePreviewStore((s) => (key ? s.records[key] : undefined))
  const status = usePreviewStore((s) => (key ? s.statuses[key]?.status : undefined))
  const busy = usePreviewStore((s) => (key ? s.busy[key] : undefined))
  const error = usePreviewStore((s) => (key ? s.errors[key] : undefined))
  const account = usePreviewStore((s) => s.account)
  const [log, setLog] = useState<PreviewLogLine[]>([])
  const [services, setServices] = useState<PreviewServiceInfo[] | null>(null)
  const [service, setService] = useState('')
  const [port, setPort] = useState('')
  const [copied, setCopied] = useState<false | 'copied' | 'failed'>(false)
  const logRef = useRef<HTMLPreElement>(null)
  /** The log's deploy and its last line's seq, as read so far */
  const deployRef = useRef<string | null>(null)
  const afterRef = useRef(0)
  /** The worktree the panel shows now: an action that ends after a switch leaves the new one's log alone */
  const shownRef = useRef(worktree.id)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const api = useMemo(() => previewApi(host), [host])
  const state = status?.state ?? (record ? undefined : 'none')
  const building = busy === 'deploy' || state === 'building' || state === 'creating'
  // Only an http(s) URL is opened, copied or shown
  const url = safeUrl(status?.url ?? record?.url)
  const blocker = deployBlocker(account, repo?.settings ?? {})
  const hasRecord = Boolean(record)

  // A new worktree in the reused panel: forget the last one's log and form.
  useEffect(() => {
    shownRef.current = worktree.id
    setLog([])
    deployRef.current = null
    afterRef.current = 0
    setServices(null)
    setService('')
    setPort('')
    clearTimeout(copyTimer.current)
    setCopied(false)
  }, [worktree.id])

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  // The service picker's choices, when it's needed.
  useEffect(() => {
    if (!visible || blocker !== 'service' || !worktree.id || services) return undefined
    let cancelled = false
    api
      .services(worktree.id)
      .then((r) => {
        if (cancelled || !host.isCurrent()) return
        setServices(r.services)
        const withPorts = r.services.find((s) => s.ports.length > 0) ?? r.services[0]
        if (withPorts) {
          setService((s) => s || withPorts.name)
          setPort((p) => p || (withPorts.ports[0] ? String(withPorts.ports[0]) : ''))
        }
      })
      .catch(() => {
        if (!cancelled && host.isCurrent()) setServices([])
      })
    return () => {
      cancelled = true
    }
  }, [api, host, visible, blocker, worktree.id, services])

  // Follow the build: status and log every 2 s while building and the panel is shown; one read when shown otherwise.
  useEffect(() => {
    if (!visible || !branch || !worktree.id || !hasRecord) return undefined
    let stop = false
    const readLog = async (): Promise<void> => {
      for (let page = 0; page < MAX_PAGES; page++) {
        const after = afterRef.current
        const r = await api.log(worktree.id, after, deployRef.current ?? undefined)
        if (stop || !host.isCurrent()) return
        if (r.deployId !== deployRef.current) {
          // Another deploy's log (a redeploy, or the first read): start it over from its first line.
          deployRef.current = r.deployId
          afterRef.current = 0
          if (after !== 0) {
            setLog([])
            continue
          }
          setLog(r.lines)
        } else setLog((prev) => appendLog(prev, r.lines))
        if (r.lines.length) afterRef.current = r.lines[r.lines.length - 1].seq
        if (r.done || r.lines.length < LOG_PAGE) return
      }
    }
    const round = async (): Promise<void> => {
      await refreshStatus(host, worktree.repoId, branch)
      if (stop) return
      await readLog().catch(() => {
        // the next round retries
      })
    }
    // While building, the next round starts FOLLOW_MS after the last one finished: rounds never overlap.
    let t: ReturnType<typeof setTimeout> | undefined
    const loop = async (): Promise<void> => {
      await round()
      if (stop || !building) return
      t = setTimeout(() => void loop(), FOLLOW_MS)
    }
    void loop()
    return () => {
      stop = true
      if (t !== undefined) clearTimeout(t)
    }
  }, [api, host, visible, worktree.id, worktree.repoId, branch, hasRecord, building])

  useEffect(() => {
    logRef.current?.scrollTo(0, logRef.current.scrollHeight)
  }, [log])

  const style = { display: visible ? 'flex' : 'none' }
  if (!branch) {
    return (
      <div className="preview-panel" style={style}>
        <p className="preview-meta">Preview needs the worktree on a branch.</p>
      </div>
    )
  }

  const store = usePreviewStore.getState()
  const deploy = async (overrides?: { service: string; port: number }): Promise<void> => {
    if (busy) return
    const id = worktree.id
    store.setError(key, null)
    store.setBusy(key, 'deploy')
    let deployed = false
    try {
      await api.deploy(id, overrides)
      deployed = true
      if (!host.isCurrent()) return
      if (shownRef.current === id) {
        deployRef.current = null
        afterRef.current = 0
        setLog([])
      }
    } catch (err) {
      if (host.isCurrent()) store.setError(key, errorText(err))
    } finally {
      if (host.isCurrent()) {
        // Even after a failure: the deploy may have made the environment (Delete then shows)
        await refreshRecords(host)
        if (deployed) await refreshStatus(host, worktree.repoId, branch)
        if (host.isCurrent()) store.setBusy(key, null)
      }
    }
  }

  const deployWithService = async (): Promise<void> => {
    const p = Number(port)
    if (!service.trim() || !Number.isInteger(p) || p < 1 || p > 65535) {
      store.setError(key, 'Choose the service and a port from 1 to 65535.')
      return
    }
    // Over what the window shows now (a pending edit included); the deploy passes them too, so it doesn't race the save.
    const shown = host.repos().find((r) => r.id === worktree.repoId)
    if (shown) host.setRepoSettings(shown.id, patched(shown.settings, { service: service.trim(), port: p }))
    await deploy({ service: service.trim(), port: p })
  }

  const remove = async (): Promise<void> => {
    if (busy) return
    const ok = await host.confirm({
      title: 'Delete preview environment',
      message: `Delete the preview environment${url ? ` ${hostOf(url)}` : ''} for ${branch}?`,
      detail: 'Its URL stops working. Deploy again to make a new one (with a new URL).',
      confirmLabel: 'Delete'
    })
    if (!ok) return
    const id = worktree.id
    store.setError(key, null)
    store.setBusy(key, 'delete')
    try {
      await api.delete(id)
      if (!host.isCurrent()) return
      await refreshRecords(host)
      if (shownRef.current === id) {
        setLog([])
        deployRef.current = null
        afterRef.current = 0
      }
    } catch (err) {
      if (host.isCurrent()) store.setError(key, errorText(err))
    } finally {
      if (host.isCurrent()) store.setBusy(key, null)
    }
  }

  const copy = (): void => {
    if (!url) return
    const show = (value: 'copied' | 'failed'): void => {
      setCopied(value)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), value === 'failed' ? 3000 : 1500)
    }
    // No clipboard (or it refuses): say so, the URL is selectable above
    if (!navigator.clipboard?.writeText) return show('failed')
    navigator.clipboard.writeText(url).then(
      () => show('copied'),
      () => show('failed')
    )
  }

  // Whenever there is an environment to delete (the account blocker is the only one that hides it)
  const deleteButton = record ? (
    <button className="btn btn-ghost" disabled={busy !== undefined} onClick={() => void remove()}>
      {busy === 'delete' ? 'Deleting…' : 'Delete'}
    </button>
  ) : null

  return (
    <div className="preview-panel" style={style}>
      {record && url ? (
        <div className="preview-row">
          <span className="preview-url">{url}</span>
          <button className="btn btn-ghost" onClick={() => openUrl(url)} title="Open in the browser (a sleeping preview wakes in a few seconds)">
            Open
          </button>
          <button className="btn btn-ghost" onClick={copy}>
            {copied === 'copied' ? 'Copied' : copied === 'failed' ? 'Copy failed — select the URL' : 'Copy'}
          </button>
        </div>
      ) : (
        <div className="preview-meta">No preview environment for {branch} yet. Deploy sends this worktree as it is on disk, uncommitted changes included.</div>
      )}

      {record && (
        <div className="preview-meta">
          {`State: ${busy === 'delete' ? 'deleting' : building ? 'building' : (state ?? '…')}`}
          {record.lastDeployAt ? ` · deployed ${formatAgo(record.lastDeployAt)}` : ''}
          {record.lastSnapshotBytes ? ` · snapshot ${formatBytes(record.lastSnapshotBytes)}` : ''}
          {` · ${record.size}`}
        </div>
      )}
      {status?.error && <div className="preview-error">{status.error}</div>}
      {error && <div className="preview-error">{error}</div>}

      {blocker === 'account' ? (
        <div className="preview-row">
          <span>Connect Trek Cloud first.</span>
          <button className="btn" onClick={() => host.openPage('pluginSettings')}>
            Set up Trek Cloud
          </button>
        </div>
      ) : blocker === 'service' ? (
        <div className="preview-form">
          <span>Public service</span>
          {services && services.length > 0 ? (
            <select
              className="settings-select"
              aria-label="Public service"
              value={service}
              onChange={(e) => {
                setService(e.target.value)
                const p = firstPortOf(services, e.target.value)
                if (p) setPort(String(p))
              }}
            >
              {services.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                  {s.ports.length ? ` (${s.ports.join(', ')})` : ''}
                </option>
              ))}
            </select>
          ) : (
            <input className="settings-select" aria-label="Public service" placeholder="service name" value={service} onChange={(e) => setService(e.target.value)} />
          )}
          <span>port</span>
          <input className="settings-select" aria-label="Port" style={{ width: 80 }} inputMode="numeric" placeholder="80" value={port} onChange={(e) => setPort(e.target.value)} />
          <button className="btn" disabled={busy !== undefined || building} onClick={() => void deployWithService()}>
            {busy === 'deploy' ? 'Deploying…' : 'Deploy'}
          </button>
          {deleteButton}
        </div>
      ) : (
        <div className="preview-row">
          <button className="btn" disabled={busy !== undefined || building} onClick={() => void deploy()}>
            {busy === 'deploy' ? 'Uploading…' : building ? 'Building…' : record ? 'Redeploy' : 'Deploy'}
          </button>
          {deleteButton}
        </div>
      )}

      {log.length > 0 && (
        <pre className="preview-log" ref={logRef}>
          {log.map((l) => l.text).join('\n')}
        </pre>
      )}

      <div className="preview-env">
        <div className="preview-meta">Environment for {branch} (KEY=value lines; over the repository&apos;s, which are in Settings → Preview)</div>
        <SettingText
          key={`${worktree.repoId} ${branch}`}
          className="env-vars-editor"
          value={branchEnvText(repo, branch)}
          rows={4}
          spellCheck={false}
          placeholder="DATABASE_URL=postgres://…"
          onCommit={(text) => {
            // Over what the window shows now (a pending edit included).
            const shown = host.repos().find((r) => r.id === worktree.repoId)
            if (!shown) return
            const current = Object.hasOwn(shown.branchSettings, branch) ? shown.branchSettings[branch] : {}
            host.setBranchSettings(shown.id, branch, patched(current, { env: text.trim() === '' ? undefined : text }))
          }}
        />
      </div>
    </div>
  )
}
