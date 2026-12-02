// A worktree's simulator on the phone or tablet (iOS Simulator S5): view-only. The picture is a WebView page
// (src/sim/page.ts: the desktop column's controller, its own /sim/stream socket, WebCodecs) that asks the app for
// the sim.* requests it needs and hears sim.device and sim.agentTouch through it (src/sim/bridge.ts). The header
// shows the device, its state, Own or Project, "Agent" after an agent's touch, and Boot or Shut down (Retry after an
// error). The page lives only while the screen is focused and the app isn't in the background: leaving or
// backgrounding closes the stream, coming back opens a fresh one. As the desktop column, the page checks again when
// the connection comes back, when the repository's project device changes, and on this project's sim.owned (the
// screen holds the project topic itself, so those reach it). The demo server has no simulator.
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, StyleSheet, Text, View } from 'react-native'
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { WebView as RNWebView, type WebViewMessageEvent } from 'react-native-webview'
import type { ServerConnection } from '../../../../../src/shared.ts'
import { SIM_HTML } from '../../../../../src/sim/simHtml.generated.ts'
import { parsePageMessage, type AppMessage, type PageView } from '../../../../../src/sim/bridge.ts'
import { appStillThere, headerButton, simEventMessage, simRequest, simRowVisible, worktreeProjectDevice } from '../../../../../src/logic/sim.ts'
import { isDemoUrl } from '../../../../../src/demo/index.ts'
import { CLIENT_VERSION } from '../../../../../src/state/ServersProvider.tsx'
import { errorMessage, useConnectionNotice, useServer, useTopic } from '../../../../../src/state/hooks.ts'
import { Button } from '../../../../../src/ui/Button.tsx'
import { colors, ui } from '../../../../../src/ui/theme.ts'

interface WebViewHandle {
  injectJavaScript(script: string): void
}
// The package types WebView as a function component without its ref; at run time it forwards one.
const WebView = RNWebView as unknown as React.ComponentType<React.ComponentProps<typeof RNWebView> & { ref?: React.Ref<WebViewHandle> }>
const SOURCE = { html: SIM_HTML }

/** sim.* are a plugin's methods, not in the core protocol's typed table (as state/teardown.ts asks env.list) */
const pluginRequest = (connection: ServerConnection) =>
  connection as unknown as { request(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown> }

export default function SimulatorScreen(): React.JSX.Element {
  const { serverId, projectId, worktreeId } = useLocalSearchParams<{ serverId: string; projectId: string; worktreeId: string }>()
  const server = useServer(serverId)
  const notice = useConnectionNotice(serverId)
  // Held here, whatever else is mounted: the project's events (sim.owned) come with it, and its repositories say
  // the project device
  const topic = useTopic(serverId, `project:${projectId}`)
  const project = topic.state === 'ready' ? topic.snapshot : null
  const web = useRef<WebViewHandle>(null)
  const [view, setView] = useState<PageView | null>(null)
  const [focused, setFocused] = useState(false)
  const [active, setActive] = useState(appStillThere(AppState.currentState))
  // A new key remounts the page (a fresh stream): each time the screen or the app comes back, and when the
  // WebView's content process died (iOS) or its renderer went (Android)
  const [mount, setMount] = useState(0)
  /** The page now on screen; a request's answer goes back only to the page that asked */
  const mountRef = useRef(mount)
  mountRef.current = mount
  /** The current page's session (sent in its `start`) */
  const sessionRef = useRef<string | null>(null)
  const remount = useCallback(() => {
    sessionRef.current = null
    setView(null)
    setMount((n) => n + 1)
  }, [])

  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      remount()
      return () => setFocused(false)
    }, [remount])
  )
  const activeRef = useRef(active)
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      const now = appStillThere(s)
      if (now && !activeRef.current) remount()
      activeRef.current = now
      setActive(now)
    })
    return () => sub.remove()
  }, [remount])
  const demo = !!server && isDemoUrl(server.entry.url)
  // The plugin turned off for the project (or the server dropped it): no page. Unknown until the project comes.
  const pluginOff = !!project && !simRowVisible(server?.connection.welcome, project.settings)
  const live = focused && active && !!server && !demo && !pluginOff

  const send = useCallback((m: AppMessage) => {
    web.current?.injectJavaScript(`window.__trek && window.__trek(${JSON.stringify(m)});true;`)
  }, [])

  // sim.device and sim.agentTouch (they carry no projectId: a device is the machine's) and this project's sim.owned
  // (as `recheck`) from the app's connection, to the page
  useEffect(() => {
    if (!server || !live) return
    return server.connection.on('event', ({ event, payload }) => {
      const m = simEventMessage(event, payload, projectId)
      if (m) send(m)
    })
  }, [server, live, projectId, send])

  // A device chosen in Settings → Simulator for the worktree's repository: neither an event nor the connection says
  // so, but the project topic does (as the desktop column's onRepoDeviceChange)
  const projectDevice = project ? worktreeProjectDevice(project.repositories, worktreeId) : undefined
  const lastDevice = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (projectDevice === undefined) return
    const before = lastDevice.current
    lastDevice.current = projectDevice
    if (live && before !== undefined && before !== projectDevice) send({ type: 'action', action: 'refresh' })
  }, [projectDevice, live, send])

  // The connection came back: the page checks again (as the desktop column's onChanged on a reconnect)
  useEffect(() => {
    if (!server || !live) return
    return server.connection.on('status', (s) => {
      if (s.status === 'connected') send({ type: 'action', action: 'refresh' })
    })
  }, [server, live, send])

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      const m = parsePageMessage(e.nativeEvent.data)
      if (!m || !server) return
      if (m.type === 'ready') {
        // A nonce per page: its requests carry it back, and a reply goes only to the page with it
        const session = `${mountRef.current}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
        sessionRef.current = session
        send({ type: 'start', session, url: server.entry.url, token: server.entry.token, projectId, worktreeId, clientVersion: CLIENT_VERSION })
      } else if (m.type === 'request') {
        // Not this page's (an earlier one's, still posting): nothing to answer
        if (m.session !== sessionRef.current) return
        const at = mountRef.current
        const { session } = m
        // The answer goes back only while the page that asked is still the one on screen
        const reply = (message: AppMessage): void => {
          if (mountRef.current === at && sessionRef.current === session) send(message)
        }
        const r = simRequest(m.method, projectId, worktreeId)
        pluginRequest(server.connection)
          .request(r.method, r.params, r.timeoutMs ? { timeoutMs: r.timeoutMs } : undefined)
          .then(
            (result) => reply({ type: 'reply', session, id: m.id, ok: true, result }),
            (err: unknown) => {
              const coded = err as { code?: unknown; details?: { reason?: unknown } } | null
              reply({
                type: 'reply',
                session,
                id: m.id,
                ok: false,
                error: {
                  message: errorMessage(err),
                  ...(typeof coded?.code === 'string' ? { code: coded.code } : {}),
                  ...(typeof coded?.details?.reason === 'string' ? { reason: coded.details.reason } : {})
                }
              })
            }
          )
      } else if (m.type === 'state') {
        setView(m.view)
      }
    },
    [server, projectId, worktreeId, send]
  )

  // No page (the plugin turned off, the demo, the screen hidden): the last view's Boot or Shut down would do nothing
  const button = live ? headerButton(view) : null
  const retry = live && view?.kind === 'error'
  return (
    <View style={ui.screen}>
      <Stack.Screen options={{ title: 'Simulator' }} />
      {notice ? <Text style={[ui.warn, { paddingHorizontal: 16, paddingVertical: 6 }]}>{notice}</Text> : null}
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.name} numberOfLines={1}>
            {view?.deviceName ?? 'Simulator'}
          </Text>
          <Text style={styles.sub} numberOfLines={1}>
            {[view?.status, view?.deviceName ? (view.own ? 'Own device' : 'Project device') : null].filter(Boolean).join(' · ')}
          </Text>
        </View>
        {view?.agent ? <Text style={styles.badge}>Agent</Text> : null}
        {button ? <Button label={button.label} disabled={button.disabled} ghost={button.action === 'shutdown'} onPress={() => send({ type: 'action', action: button.action })} /> : null}
        {retry ? <Button label="Retry" ghost onPress={() => send({ type: 'action', action: 'retry' })} /> : null}
      </View>
      <View style={{ flex: 1 }}>
        {demo ? (
          <View style={ui.pad}>
            <Text style={ui.muted}>The demo has no simulator.</Text>
          </View>
        ) : pluginOff ? (
          <View style={ui.pad}>
            <Text style={ui.muted}>The iOS Simulator plugin is off for this project.</Text>
          </View>
        ) : live ? (
          <WebView
            key={mount}
            ref={web}
            source={SOURCE}
            originWhitelist={['about:*']}
            // The page loads nothing and goes nowhere: only its own about:blank (the inline HTML's first load). Its
            // one connection is the WebSocket it opens itself (its CSP allows only ws: and wss:).
            onShouldStartLoadWithRequest={(r: { url: string }) => r.url.startsWith('about:')}
            onOpenWindow={() => {}}
            onContentProcessDidTerminate={remount}
            onRenderProcessGone={remount}
            javaScriptEnabled
            domStorageEnabled={false}
            allowFileAccess={false}
            allowsLinkPreview={false}
            setSupportMultipleWindows={false}
            scrollEnabled={false}
            bounces={false}
            onMessage={onMessage}
            style={{ backgroundColor: colors.bg }}
          />
        ) : null}
      </View>
      {demo || pluginOff ? null : <Text style={styles.foot}>Touch the simulator from the desktop app.</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border
  },
  name: { color: colors.text, fontSize: 16, fontWeight: '600' },
  sub: { color: colors.muted, fontSize: 13, marginTop: 2 },
  badge: {
    color: '#ffffff',
    backgroundColor: colors.accent,
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden'
  },
  foot: { color: colors.muted, fontSize: 12, textAlign: 'center', paddingVertical: 8 }
})
