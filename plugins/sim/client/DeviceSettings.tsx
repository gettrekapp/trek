// Settings → Simulator (iOS Simulator S1b-1): the repository's simulator, picked from the server Mac's devices
// grouped by runtime, or None; and why the simulator is unavailable, when it is. Core shows the tab, its heading
// and the repository picker. S3: Trek's own devices (worktrees' Own simulators) aren't offered, and a second row sets
// how many own simulators the server keeps booted at once.
import { useEffect, useRef, useState } from 'react'
import { usePluginHost, type PluginRepo } from '../../../src/shared/plugins/client.ts'
import { createSimApi, errorMessage, type SimApi, type SimDevice, type SimDeviceEvent, type SimStatus } from './api.ts'
import { BOOT_LIMIT_MAX, BOOT_LIMIT_MIN, deviceStateLabel, devicesByRuntime, parseBootLimit, pickableDevices, projectDeviceOf, withProjectDevice } from './devices.ts'

export function DeviceSettings({ repo }: { repo: PluginRepo }): React.JSX.Element {
  const host = usePluginHost()
  const [status, setStatus] = useState<SimStatus | null>(null)
  const [devices, setDevices] = useState<SimDevice[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const api = createSimApi(host)
    let alive = true
    // Only the newest load may write: an older one answering late would show stale devices
    let seq = 0
    // A device added or removed on the server shows on the next onChanged (or when the tab opens again)
    const load = async (): Promise<void> => {
      const mine = ++seq
      const current = (): boolean => alive && mine === seq
      try {
        const s = await api.status()
        if (!current()) return
        setStatus(s)
        if (!s.available) { setDevices(null); setError(null); return }
        const { devices } = await api.devices()
        if (!current()) return
        setDevices(devices)
        setError(null)
      } catch (err) {
        if (current()) setError(errorMessage(err))
      }
    }
    void load()
    const offChanged = host.onChanged(() => void load())
    const offDevice = host.onEvent<SimDeviceEvent>('device', (e) => {
      if (!e || typeof e.udid !== 'string') return
      setDevices((list) => list && list.map((d) => (d.udid === e.udid ? { ...d, state: e.state } : d)))
    })
    return () => {
      alive = false
      offChanged()
      offDevice()
    }
  }, [host])

  const chosen = projectDeviceOf(repo.settings)
  const choose = (udid: string): void => {
    // Built on what the window shows now (a pending edit included), so a quick second edit keeps the first.
    const shown = host.repos().find((r) => r.id === repo.id) ?? repo
    host.setRepoSettings(repo.id, withProjectDevice(shown.settings, udid || null))
  }
  const missing = chosen !== null && devices !== null && !devices.some((d) => d.udid === chosen)

  return (
    <>
      <div className="settings-row">
        <span className="settings-label">
          <span className="settings-name">Simulator</span>
          <span className="settings-desc">
            The server Mac&apos;s simulator that this repository&apos;s worktrees show in their Simulator column.
          </span>
          {status && !status.available && (
            <span className="settings-desc settings-warn">{status.problem ?? 'The iOS Simulator is not available on this server'}</span>
          )}
          {error && <span className="settings-desc settings-warn">{error}</span>}
          {missing && <span className="settings-desc settings-warn">The chosen simulator no longer exists on the server</span>}
        </span>
        <select
          className="settings-select"
          aria-label="Simulator"
          value={chosen ?? ''}
          disabled={devices === null && chosen === null}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">None</option>
          {chosen !== null && (devices === null || missing) && <option value={chosen}>{devices === null ? chosen : `Missing (${chosen})`}</option>}
          {devices &&
            devicesByRuntime(pickableDevices(devices, chosen)).map((group) => (
              <optgroup key={group.runtime} label={group.runtime}>
                {group.devices.map((d) => (
                  <option key={d.udid} value={d.udid}>
                    {`${d.name} — ${deviceStateLabel(d.state)}`}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
      </div>
      {status?.available && <BootLimitRow />}
    </>
  )
}

const BOOT_LIMIT_ERROR = `A whole number from ${BOOT_LIMIT_MIN} to ${BOOT_LIMIT_MAX}`

/** "Own simulators booted at once": the server's limit, for every project; a draft committed on blur or Enter */
function BootLimitRow(): React.JSX.Element {
  const host = usePluginHost()
  const apiRef = useRef<SimApi | null>(null)
  apiRef.current ??= createSimApi(host)
  const [limit, setLimit] = useState<number | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const cancelled = useRef(false)
  /** Only the newest load or save may write */
  const seq = useRef(0)

  useEffect(() => {
    const api = createSimApi(host)
    apiRef.current = api
    let alive = true
    const load = async (): Promise<void> => {
      const mine = ++seq.current
      try {
        const { limit } = await api.bootLimit()
        if (!alive || mine !== seq.current) return
        setLimit(limit)
        setError(null)
      } catch (err) {
        if (alive && mine === seq.current) setError(errorMessage(err))
      }
    }
    void load()
    const offChanged = host.onChanged(() => void load())
    return () => {
      alive = false
      offChanged()
    }
  }, [host])

  const commit = async (text: string): Promise<void> => {
    const n = parseBootLimit(text)
    if (n === null) { setError(BOOT_LIMIT_ERROR); return }
    if (n === limit) { setError(null); return }
    const mine = ++seq.current
    setLimit(n)
    try {
      const answer = await apiRef.current!.setBootLimit(n)
      if (mine !== seq.current) return
      setLimit(answer.limit)
      setError(null)
    } catch (err) {
      if (mine !== seq.current) return
      setError(errorMessage(err))
      // What the server has
      try {
        const { limit } = await apiRef.current!.bootLimit()
        if (mine === seq.current) setLimit(limit)
      } catch { /* the error above stays */ }
    }
  }

  return (
    <div className="settings-row">
      <span className="settings-label">
        <span className="settings-name">Own simulators booted at once</span>
        <span className="settings-desc">For this server, every project: booting one more shuts down the least recently used.</span>
        {error && <span className="settings-desc settings-warn">{error}</span>}
      </span>
      <input
        className="sim-number"
        type="number"
        aria-label="Own simulators booted at once"
        min={BOOT_LIMIT_MIN}
        max={BOOT_LIMIT_MAX}
        step={1}
        disabled={limit === null}
        value={draft ?? (limit === null ? '' : String(limit))}
        onFocus={() => {
          cancelled.current = false
          setDraft(limit === null ? '' : String(limit))
          // The text it complained about is gone (reverted): a fresh try
          setError((e) => (e === BOOT_LIMIT_ERROR ? null : e))
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (!cancelled.current && draft !== null) void commit(draft)
          cancelled.current = false
          setDraft(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') cancelled.current = true
          if (e.key === 'Escape' || e.key === 'Enter') e.currentTarget.blur()
        }}
      />
    </div>
  )
}
