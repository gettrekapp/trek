// Core's terminal for a plugin (shell terminals, host.components.Terminal): the same xterm, attach, resize and
// reconnect as a session's pane, without the session's bar, queue or restart.
import { useContext, useEffect, useRef, useSyncExternalStore } from 'react'
import { PluginHostContext, type PluginTerminalProps } from '../../../shared/plugins/client.ts'
import { useAppStore } from '../store'
import {
  dropPluginTerminal,
  fitTerminal,
  focusTerminal,
  pluginTerminalsGeneration,
  sendV2Size,
  showPluginTerminal,
  subscribePluginTerminals
} from '../terminals'

export function PluginTerminal({ id, ptyId, visible }: PluginTerminalProps): React.JSX.Element {
  const host = useContext(PluginHostContext)
  const entryId = `plugin:${host?.id ?? 'unknown'}:${id}`
  const ref = useRef<HTMLDivElement>(null)
  const offline = useAppStore((s) => s.serverOffline)

  // Bumped when the window drops its plugin terminals (its server went or changed): ask again.
  const generation = useSyncExternalStore(subscribePluginTerminals, pluginTerminalsGeneration)

  useEffect(() => {
    showPluginTerminal(entryId, ptyId, ref.current)
  }, [entryId, ptyId, generation])

  // Unmounted (or another id): the xterm goes; the pty runs on in the server.
  useEffect(() => () => dropPluginTerminal(entryId), [entryId])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(() => fitTerminal(entryId))
    observer.observe(el)
    return () => observer.disconnect()
  }, [entryId])

  useEffect(() => {
    if (!visible) return
    requestAnimationFrame(() => {
      // The pty keeps the last resizer's size: claim it on every show (it fits too).
      if (!sendV2Size(entryId)) fitTerminal(entryId)
      focusTerminal(entryId)
    })
  }, [visible, entryId, ptyId])

  // Back online: a shown pane claims its size again, as TerminalPane does.
  const wasOffline = useRef(offline)
  useEffect(() => {
    const back = wasOffline.current && !offline
    wasOffline.current = offline
    if (back && visible) requestAnimationFrame(() => sendV2Size(entryId))
  }, [visible, offline, entryId])

  return (
    <div className="terminal-pane plugin-terminal" style={{ display: visible ? 'flex' : 'none' }} onMouseDown={() => focusTerminal(entryId)}>
      <div className="terminal-main">
        <div ref={ref} className="terminal-host" />
      </div>
    </div>
  )
}
