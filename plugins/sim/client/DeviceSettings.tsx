// Settings → Simulator (iOS Simulator S1b-1): the repository's simulator, picked from the server Mac's devices
// grouped by runtime, or None; and why the simulator is unavailable, when it is. Core shows the tab, its heading
// and the repository picker.
import { useEffect, useState } from 'react'
import { usePluginHost, type PluginRepo } from '../../../src/shared/plugins/client.ts'
import { createSimApi, errorMessage, type SimDevice, type SimDeviceEvent, type SimStatus } from './api.ts'
import { deviceStateLabel, devicesByRuntime, projectDeviceOf, withProjectDevice } from './devices.ts'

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
          devicesByRuntime(devices).map((group) => (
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
  )
}
