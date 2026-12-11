// Settings' Plugins tab: the plugins as a list (grouped by how each stands in this project) and
// the selected one's detail beside it — its switch for this project and, while it is on, its own
// settings. In a narrow panel the list fills the tab and a row opens its detail (styles.css).
// The rules are pluginsTab.ts's; the selection is SettingsPanel's. The server's installed feature
// plugins (installable feature plugins 0b) are listed too: a loaded one as a built-in is, the others
// (not allowed in this app, updated, failed to load, or server only) in an Installed group with
// their Allow, Retry or Reload button and the project's switch (the server runs a feature's server
// half by it, whether or not its UI runs in this app).
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useListDetail } from '../components/useListDetail'
import { getBackend, subscribeBackend } from '../backend'
import { useAgentCatalog } from '../agents'
import { useAppStore } from '../store'
import { useAppSettings } from '../useAppSettings'
import { MAX_ALLOWED_PER_SERVER } from '../../../shared/appSettings'
import { PluginScope, usePluginEntries, welcomeKey, type PluginEntry } from './PluginHost'
import { installedFeatureStatus, pluginActive, type PluginStatus } from './presence'
import { allowConfirm, featureAllowance, installedFeatures, isInstalledPlugin, type InstalledFeature } from './installedFeatures'
import { BUILTIN_CLIENT_PLUGIN_IDS, featureLoads } from './windowPlugins'
import { ThemeInstallRow } from './ThemeInstallRow'
import { canInstallThemes } from './themeInstall'
import { useInstalledStatus } from './useInstalledStatus'
import {
  installedDetail,
  installedDetailActions,
  installedRow,
  installedServerSuffix,
  installedSwitchNote,
  installedSwitchRow,
  pluginDetailNote,
  pluginGroups,
  pluginSwitchLabel,
  resolveSelection,
  type InstalledAction,
  type PluginRow,
  type PluginSelection
} from './pluginsTab'

/** Whether Settings has anything to show for plugins: the Plugins tab shows with it (with any installed feature too). */
export function hasPluginSettings(entries: readonly PluginEntry[], installed: readonly InstalledFeature[] = []): boolean {
  return installed.length > 0 || (entries.length > 0 && !entries.every((e) => e.status === 'unknown'))
}

/** The window's server's installed feature plugins (none in an empty window, none with a built-in's id), following its list. */
export function useInstalledFeatures(): InstalledFeature[] {
  const backend = useSyncExternalStore(subscribeBackend, getBackend)
  const key = useSyncExternalStore(subscribeBackend, welcomeKey)
  return useMemo(
    () => installedFeatures(backend.plugins.projectId ? backend.plugins.welcome()?.plugins : undefined, BUILTIN_CLIENT_PLUGIN_IDS),
    // `key` stands for the welcome, which the backend holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backend, key]
  )
}

const NO_ALLOWED: Readonly<Record<string, string>> = Object.freeze({})

const ACTION_LABELS: Record<InstalledAction, string> = {
  allow: 'Allow',
  retry: 'Retry',
  reload: 'Reload'
}

/** An installed feature's buttons: each named for the plugin ("Allow PR Apps"). */
function InstalledActions({
  name,
  actions,
  busy,
  onAction
}: {
  name: string
  actions: readonly InstalledAction[]
  busy: boolean
  onAction: (action: InstalledAction) => void
}): React.JSX.Element | null {
  if (actions.length === 0) return null
  return (
    <span className="plugins-row-actions">
      {actions.map((action) => (
        <button key={action} type="button" className="btn btn-ghost plugins-action" aria-label={`${ACTION_LABELS[action]} ${name}`} disabled={busy} onClick={() => onAction(action)}>
          {ACTION_LABELS[action]}
        </button>
      ))}
    </span>
  )
}

interface Props {
  /** The row the user picked; null before any pick (the first row shows) */
  chosen: PluginSelection | null
  onChoose: (selection: PluginSelection) => void
}

/**
 * The project's switch for a plugin: a checkbox drawn as a switch. Nothing on a server older than
 * plugins. `label` is its accessible name where the words beside it are not the default's.
 */
function PluginSwitch({ row, label, onChange }: { row: PluginRow; label?: string; onChange: (enabled: boolean) => void }): React.JSX.Element | null {
  if (row.control === 'none') return null
  return (
    <input
      type="checkbox"
      role="switch"
      className="plugin-switch"
      aria-label={label ?? `${row.name} for this project`}
      disabled={row.control === 'disabled'}
      checked={row.status === 'on'}
      onChange={(e) => onChange(e.target.checked)}
    />
  )
}

/** A plugin's tile: the first letter of its name. */
function PluginIcon({ name, large }: { name: string; large?: true }): React.JSX.Element {
  return (
    <span className={`plugins-icon${large ? ' large' : ''}`} aria-hidden="true">
      {name.trim().slice(0, 1).toUpperCase()}
    </span>
  )
}

export function PluginsSettings({ chosen, onChoose }: Props): React.JSX.Element | null {
  const entries = usePluginEntries()
  // The plugins that offer agents (the server's agentInfo): off, they hide those agents for new sessions.
  const catalog = useAgentCatalog()
  const agentPlugins = new Set(catalog.agents.flatMap((a) => (a.plugin ? [a.plugin] : [])))
  const setPluginEnabled = useAppStore((s) => s.setPluginEnabled)
  const projectName = useAppStore((s) => s.project?.name ?? '')
  const projectPlugins = useAppStore((s) => s.project?.plugins)
  const installed = useInstalledFeatures()
  const loadStates = useSyncExternalStore(featureLoads.subscribe, featureLoads.states)
  const { states: serverStates, retry } = useInstalledStatus()
  const serverWindow = useAppStore((s) => s.serverWindow)
  const appSettings = useAppSettings()
  const byServer = appSettings?.allowedPlugins
  const allowed = (serverWindow && byServer && Object.hasOwn(byServer, serverWindow.serverEntryId) ? byServer[serverWindow.serverEntryId] : undefined) ?? NO_ALLOWED
  /** What an Allow, Retry or Reload last said, by plugin id (cleared when it is pressed again) */
  const [notices, setNotices] = useState<Readonly<Record<string, string>>>({})
  /** The plugins whose Allow or Retry is out */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const pane = useListDetail({
    hasSelection: chosen !== null,
    scroller: '.settings-scroll',
    selectedRow: '.plugins-row.selected .plugins-row-main'
  })
  const root = pane.root

  /** The plugin whose list switch was just flipped, and what to: until the next change of any row's group. */
  const flipped = useRef<{ id: string; to: PluginStatus } | null>(null)
  // The groups are these statuses' (pluginGroups): a change here is a row changing group.
  const standing = entries.map((e) => `${e.plugin.manifest.id}:${e.status}`).join('|')
  useLayoutEffect(() => {
    const pending = flipped.current
    flipped.current = null
    // A flip that did not take (the change is another row's, or this one's being undone) leaves the focus alone.
    if (!pending || entries.find((e) => e.plugin.manifest.id === pending.id)?.status !== pending.to) return
    // The row was remounted in another group, which took the focus off its switch: put it back,
    // unless the user has moved the focus somewhere else since.
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    root.current?.querySelector<HTMLElement>(`.plugins-list [data-plugin="${CSS.escape(pending.id)}"] input.plugin-switch`)?.focus({ preventScroll: true })
    // `standing` stands for the entries' statuses, which is all this reads of them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [standing])

  if (!hasPluginSettings(entries, installed)) return null
  // A server older than plugins: no switches (its plugins are always on), only their sections.
  const welcome = getBackend().plugins.welcome()
  const legacyServer = welcome?.plugins === undefined
  const serverName = welcome?.serverName ?? ''
  const groups = pluginGroups(
    entries.map((e) => ({
      id: e.plugin.manifest.id,
      name: e.plugin.manifest.name,
      status: e.status,
      required: e.required
    })),
    projectName,
    legacyServer
  )
  // A loaded installed feature in a group: its server half's words join its line (built-ins' rows are untouched).
  const installedIds = new Set(installed.map((f) => f.id))
  const groupLine = (row: PluginRow): string | null => {
    const suffix = installedIds.has(row.id) ? installedServerSuffix(serverStates[row.id]) : ''
    return suffix ? `${row.line ?? ''}${suffix}`.replace(/^ · /, '') : row.line
  }
  const listed = new Set(groups.flatMap((g) => g.rows.map((r) => r.id)))
  // The installed features with no row above: not allowed, updated, not loaded (yet), or server only.
  // Each with the project's switch: on, it runs the server half for this project (its UI also needs Allow).
  const installedRows = installed
    .filter((f) => !listed.has(f.id))
    .map((feature) => {
      const allowance = featureAllowance(feature, Object.hasOwn(allowed, feature.id) ? allowed[feature.id] : undefined)
      return {
        feature,
        allowance,
        row: installedRow(feature, {
          allowance,
          serverName,
          load: loadStates[feature.id],
          server: serverStates[feature.id]
        }),
        switchRow: installedSwitchRow(feature, installedFeatureStatus(feature.id, welcome, projectPlugins))
      }
    })
  const selection = resolveSelection(
    groups,
    chosen,
    installedRows.map((r) => r.feature.id)
  )
  const selectedRow = selection ? groups.flatMap((g) => g.rows).find((r) => r.id === selection.id) : undefined
  const selectedEntry = selectedRow ? entries.find((e) => e.plugin.manifest.id === selectedRow.id) : undefined
  const selectedInstalledOnly = !selectedRow && selection ? installedRows.find((r) => r.feature.id === selection.id) : undefined
  // An installed feature that has its entry: its version line says Installed, and its server half shows above its settings.
  const selectedFeature = selectedEntry && isInstalledPlugin(selectedEntry.plugin) ? installed.find((f) => f.id === selectedEntry.plugin.manifest.id) : undefined

  const setNotice = (id: string, text: string | null): void =>
    setNotices((had) => {
      if (text === null) {
        if (!Object.hasOwn(had, id)) return had
        const { [id]: _gone, ...rest } = had
        return rest
      }
      return { ...had, [id]: text }
    })
  const allow = async (feature: InstalledFeature): Promise<void> => {
    const sha = feature.clientSha256
    if (!sha) return
    if (!serverWindow) {
      setNotice(feature.id, 'Open a project on this server to allow plugins.')
      return
    }
    const entryId = serverWindow.serverEntryId
    if (!(await window.api.confirm(allowConfirm(feature, serverName)))) return
    // Count the server's entries first: past the cap the hash is not stored, which is the one cause worth naming.
    const before = byServer && Object.hasOwn(byServer, entryId) ? byServer[entryId] : undefined
    const atCap = before !== undefined && Object.keys(before).length >= MAX_ALLOWED_PER_SERVER && !Object.hasOwn(before, feature.id)
    try {
      const next = await window.api.appSettings.update({
        allowedPlugins: { [entryId]: { [feature.id]: sha } }
      })
      // The app keeps at most MAX_ALLOWED_PER_SERVER plugins per server: past that, the hash was not stored.
      const kept = next.allowedPlugins && Object.hasOwn(next.allowedPlugins, entryId) ? next.allowedPlugins[entryId] : undefined
      if (!kept || !Object.hasOwn(kept, feature.id) || kept[feature.id] !== sha) {
        setNotice(
          feature.id,
          atCap ? `Could not keep ${feature.name} allowed: this app already allows ${MAX_ALLOWED_PER_SERVER} plugins for this server.` : `Could not keep ${feature.name} allowed in this app.`
        )
      }
    } catch (err) {
      setNotice(feature.id, `Could not allow ${feature.name}. (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  const act = (feature: InstalledFeature, action: InstalledAction): void => {
    setNotice(feature.id, null)
    if (action === 'reload') {
      featureLoads.retry(feature.id)
      return
    }
    setBusy((b) => new Set(b).add(feature.id))
    const done = (): void =>
      setBusy((b) => {
        const next = new Set(b)
        next.delete(feature.id)
        return next
      })
    if (action === 'allow') void allow(feature).finally(done)
    else
      retry(feature.id)
        .catch((err: unknown) => setNotice(feature.id, `Could not retry ${feature.name}. (${err instanceof Error ? err.message : String(err)})`))
        .finally(done)
  }

  const open = (id: string): void => {
    onChoose({ kind: 'plugin', id })
    pane.open()
  }
  const flip = (id: string, enabled: boolean): void => {
    flipped.current = { id, to: enabled ? 'on' : 'off' }
    setPluginEnabled(id, enabled)
  }

  const Settings = selectedEntry && pluginActive(selectedEntry.status) ? selectedEntry.plugin.slots?.settings : undefined
  const note = selectedEntry
    ? pluginDetailNote(selectedEntry.status, {
        required: selectedEntry.required,
        offersAgents: agentPlugins.has(selectedEntry.plugin.manifest.id)
      })
    : null
  const switchLabel = selectedRow ? pluginSwitchLabel(selectedRow.status, projectName, selectedEntry?.required === true) : ''
  // A label only around a switch that works: with none, or a disabled one, the words are not a control's.
  const working = selectedRow?.control === 'switch'
  const SwitchWrap = working ? 'label' : 'div'

  return (
    <div className={`list-detail plugins-tab${pane.showDetail ? ' detail-open' : ''}`} ref={root}>
      <nav className="list-detail-list plugins-list" aria-label="Plugins">
        {/* Not drawn: the groups' h4s and the detail's h3 need a heading above them. */}
        <h3 className="plugins-heading">Plugins</h3>
        {legacyServer && <p className="settings-desc plugins-legacy">This server is older than Trek&apos;s plugins: update it to turn them on or off per project.</p>}
        {groups.map((group) => (
          <section key={group.id} className="plugins-group" aria-label={group.heading}>
            <h4 className="plugins-group-head">{group.heading}</h4>
            {group.rows.map((row) => (
              <div key={row.id} className={`plugins-row${row.id === selection?.id ? ' selected' : ''}${row.dim ? ' dim' : ''}`} data-plugin={row.id}>
                <button type="button" className="plugins-row-main" aria-current={row.id === selection?.id ? 'true' : undefined} onClick={() => open(row.id)}>
                  <PluginIcon name={row.name} />
                  <span className="plugins-row-text">
                    <span className="plugins-row-name">{row.name}</span>
                    {groupLine(row) && <span className="plugins-row-line">{groupLine(row)}</span>}
                  </span>
                </button>
                <PluginSwitch row={row} onChange={(enabled) => flip(row.id, enabled)} />
                <span className="list-detail-chevron plugins-chevron" aria-hidden="true">
                  ›
                </span>
              </div>
            ))}
          </section>
        ))}
        {installedRows.length > 0 && (
          <section className="plugins-group" aria-label={`Installed · ${installedRows.length}`}>
            <h4 className="plugins-group-head">Installed · {installedRows.length}</h4>
            {installedRows.map(({ feature, row, switchRow }) => (
              <div key={row.id} className={`plugins-row installed${row.id === selection?.id ? ' selected' : ''}${row.actions.length > 0 ? ' dim' : ''}`} data-plugin={row.id}>
                <button type="button" className="plugins-row-main" aria-current={row.id === selection?.id ? 'true' : undefined} onClick={() => open(row.id)}>
                  <PluginIcon name={row.name} />
                  <span className="plugins-row-text">
                    <span className="plugins-row-name">{row.name}</span>
                    <span className="plugins-row-line">{row.line}</span>
                    {notices[row.id] && (
                      <span className="plugins-row-line plugins-row-notice" role="status">
                        {notices[row.id]}
                      </span>
                    )}
                  </span>
                </button>
                <InstalledActions name={row.name} actions={row.actions} busy={busy.has(row.id)} onAction={(action) => act(feature, action)} />
                <PluginSwitch row={switchRow} onChange={(enabled) => setPluginEnabled(row.id, enabled)} />
                <span className="list-detail-chevron plugins-chevron" aria-hidden="true">
                  ›
                </span>
              </div>
            ))}
          </section>
        )}
        {!legacyServer && <p className="settings-desc plugins-scope">Switches are for this project. Keys and other setup are shared by every project on the server.</p>}
        {canInstallThemes(welcome) && <ThemeInstallRow key={welcomeKey()} kind="plugin" themes={[]} />}
      </nav>

      {selectedEntry && selectedRow && (
        <section className="list-detail-detail plugins-detail" aria-label={selectedRow.name}>
          <button type="button" className="list-detail-back plugins-back" ref={pane.backButton} onClick={pane.back}>
            ‹ Plugins
          </button>
          <div className="plugins-detail-head">
            <PluginIcon name={selectedRow.name} large />
            <div className="plugins-detail-text">
              <h3>
                {selectedRow.name}{' '}
                <span className="plugins-version">
                  {selectedFeature ? installedDetail(selectedFeature, serverStates[selectedFeature.id]).version : `${selectedEntry.plugin.manifest.version} · Built in`}
                </span>
              </h3>
              <p className="settings-desc">{selectedEntry.plugin.manifest.description}</p>
            </div>
            <SwitchWrap className={`plugins-detail-switch${working ? '' : ' static'}`}>
              <span>{switchLabel}</span>
              <PluginSwitch row={selectedRow} label={`${selectedRow.name}: ${switchLabel}`} onChange={(enabled) => setPluginEnabled(selectedRow.id, enabled)} />
            </SwitchWrap>
          </div>
          {note && <p className="settings-desc plugins-note">{note}</p>}
          {selectedFeature && (
            <InstalledServerLine
              feature={selectedFeature}
              server={installedDetail(selectedFeature, serverStates[selectedFeature.id]).server}
              actions={installedDetailActions([], serverStates[selectedFeature.id])}
              notice={notices[selectedFeature.id]}
              busy={busy.has(selectedFeature.id)}
              onAction={(action) => act(selectedFeature, action)}
            />
          )}
          {/* The plugin's own section: its heading is the detail's, so the stylesheet hides it. */}
          {Settings && (
            <div className="plugin-settings">
              <PluginScope key={selectedEntry.key} entry={selectedEntry}>
                <Settings />
              </PluginScope>
            </div>
          )}
        </section>
      )}

      {selectedInstalledOnly && (
        <section className="list-detail-detail plugins-detail" aria-label={selectedInstalledOnly.row.name}>
          <button type="button" className="list-detail-back plugins-back" ref={pane.backButton} onClick={pane.back}>
            ‹ Plugins
          </button>
          <div className="plugins-detail-head">
            <PluginIcon name={selectedInstalledOnly.row.name} large />
            <div className="plugins-detail-text">
              <h3>
                {selectedInstalledOnly.row.name} <span className="plugins-version">{installedDetail(selectedInstalledOnly.feature, serverStates[selectedInstalledOnly.feature.id]).version}</span>
              </h3>
              {selectedInstalledOnly.feature.description && <p className="settings-desc">{selectedInstalledOnly.feature.description}</p>}
            </div>
            <InstalledSwitch row={selectedInstalledOnly.switchRow} projectName={projectName} onChange={(enabled) => setPluginEnabled(selectedInstalledOnly.feature.id, enabled)} />
          </div>
          {installedSwitchNote(selectedInstalledOnly.allowance, selectedInstalledOnly.switchRow.status) && (
            <p className="settings-desc plugins-note">{installedSwitchNote(selectedInstalledOnly.allowance, selectedInstalledOnly.switchRow.status)}</p>
          )}
          {/* The row's own line where it is about this app (allowing, loading); its server half has its own line below. */}
          {!(selectedInstalledOnly.row.actions.length === 1 && selectedInstalledOnly.row.actions[0] === 'retry') &&
            (selectedInstalledOnly.row.actions.length > 0 || loadStates[selectedInstalledOnly.feature.id] !== undefined) && (
              <p className="settings-desc plugins-note">{selectedInstalledOnly.row.line}</p>
            )}
          <InstalledServerLine
            feature={selectedInstalledOnly.feature}
            server={installedDetail(selectedInstalledOnly.feature, serverStates[selectedInstalledOnly.feature.id]).server}
            actions={installedDetailActions(selectedInstalledOnly.row.actions, serverStates[selectedInstalledOnly.feature.id])}
            notice={notices[selectedInstalledOnly.feature.id]}
            busy={busy.has(selectedInstalledOnly.feature.id)}
            onAction={(action) => act(selectedInstalledOnly.feature, action)}
          />
        </section>
      )}
    </div>
  )
}

/** An installed-only feature's switch in its detail, with its words: as a loaded plugin's (nothing before the welcome). */
function InstalledSwitch({ row, projectName, onChange }: { row: PluginRow; projectName: string; onChange: (enabled: boolean) => void }): React.JSX.Element | null {
  if (row.control === 'none') return null
  const label = pluginSwitchLabel(row.status, projectName)
  const working = row.control === 'switch'
  const Wrap = working ? 'label' : 'div'
  return (
    <Wrap className={`plugins-detail-switch${working ? '' : ' static'}`}>
      <span>{label}</span>
      <PluginSwitch row={row} label={`${row.name}: ${label}`} onChange={onChange} />
    </Wrap>
  )
}

/** An installed feature's server half in its detail, its buttons and what the last of them said. */
function InstalledServerLine({
  feature,
  server,
  actions,
  notice,
  busy,
  onAction
}: {
  feature: InstalledFeature
  server: string | null
  actions: readonly InstalledAction[]
  notice: string | undefined
  busy: boolean
  onAction: (action: InstalledAction) => void
}): React.JSX.Element | null {
  if (!server && actions.length === 0 && !notice) return null
  return (
    <div className="plugins-installed">
      {server && <p className="settings-desc plugins-note">{server}</p>}
      <InstalledActions name={feature.name} actions={actions} busy={busy} onAction={onAction} />
      {notice && (
        <p className="settings-desc plugins-note plugins-notice" role="status">
          {notice}
        </p>
      )}
    </div>
  )
}
