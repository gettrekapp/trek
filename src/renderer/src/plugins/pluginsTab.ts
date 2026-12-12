// Settings → Plugins (the list-and-detail tab): how the plugins group into the list, what each
// row says, which row is selected, and the detail pane's words. Pure: imported by tests.
import type { PluginStatus } from './presence.ts'
import type { FeatureAllowance, InstalledFeature } from './installedFeatures.ts'
import type { FeatureLoadState } from './featureLoads.ts'

/** A plugin as the tab needs it: from a PluginEntry's manifest and status. */
export interface PluginRowInput {
  id: string
  name: string
  status: PluginStatus
  /** The server lists it as required (plugins A1b): on in every project, its switch locked */
  required?: boolean
}

/** The selected row. `theme` is for installed themes (a later phase): a theme may carry a built-in's id, so the kind is part of the selection. */
export interface PluginSelection {
  kind: 'plugin' | 'theme'
  id: string
}

export interface PluginRow extends PluginRowInput {
  /** The row's second line; null where it has none */
  line: string | null
  /** The project's switch, the same switch disabled, or no control (a server older than plugins) */
  control: 'switch' | 'disabled' | 'none'
  /** The name is drawn muted */
  dim: boolean
}

export type PluginGroupId = 'on' | 'off' | 'missing' | 'legacy'

export interface PluginGroup {
  id: PluginGroupId
  heading: string
  rows: PluginRow[]
}

const LINES: Record<PluginStatus, string | null> = {
  on: null,
  off: 'Off in this project',
  missing: 'Not available on this server',
  legacy: 'Always on · update the server to switch it',
  unknown: null
}

/** A row's second line, from the plugin's status alone. */
export const pluginRowLine = (status: PluginStatus): string | null => LINES[status]

const projectWords = (projectName: string): string => projectName || 'this project'

function toRow(input: PluginRowInput): PluginRow {
  const locked = input.required === true && input.status === 'on'
  return {
    id: input.id,
    name: input.name,
    status: input.status,
    line: locked ? 'Always on' : pluginRowLine(input.status),
    control: input.status === 'legacy' ? 'none' : input.status === 'missing' || locked ? 'disabled' : 'switch',
    dim: input.status === 'off' || input.status === 'missing'
  }
}

const HEADINGS: Record<Exclude<PluginGroupId, 'legacy'>, (count: number, projectName: string) => string> = {
  on: (count, projectName) => `On in ${projectWords(projectName)} · ${count}`,
  off: (count) => `Off · ${count}`,
  missing: (count) => `Not available · ${count}`
}

const ORDER = ['on', 'off', 'missing'] as const

/**
 * The list's groups, in order, each with its rows in the plugins' own order; a group with no row
 * is left out. A server older than plugins (`legacyServer`) has one group: what it runs, with no
 * switch. On a server that lists plugins, a `legacy` one (core runs it there: the agents on 0.12.0,
 * GitHub before P3) is in the On group, with no switch. A plugin whose status is not known yet is
 * not listed.
 */
export function pluginGroups(inputs: readonly PluginRowInput[], projectName: string, legacyServer: boolean): PluginGroup[] {
  if (legacyServer) {
    const rows = inputs.filter((i) => i.status === 'legacy').map(toRow)
    return rows.length > 0 ? [{ id: 'legacy', heading: `On this server · ${rows.length}`, rows }] : []
  }
  const groups: PluginGroup[] = []
  for (const id of ORDER) {
    const rows = inputs.filter((i) => i.status === id || (id === 'on' && i.status === 'legacy')).map(toRow)
    if (rows.length > 0)
      groups.push({
        id,
        heading: HEADINGS[id](rows.length, projectName),
        rows
      })
  }
  return groups
}

/**
 * The row on show: the chosen one while the list holds it, else the list's first row; null with no
 * rows. `extraIds` are the rows listed after the groups (installed features with no entry).
 */
export function resolveSelection(groups: readonly PluginGroup[], chosen: PluginSelection | null, extraIds: readonly string[] = []): PluginSelection | null {
  const ids = [...groups.flatMap((g) => g.rows.map((r) => r.id)), ...extraIds]
  if (chosen?.kind === 'plugin' && ids.includes(chosen.id)) return chosen
  return ids.length > 0 ? { kind: 'plugin', id: ids[0] } : null
}

/** What the plugin's detail says (null: nothing): in place of its settings while it is off or missing, and above them for a required one. */
export function pluginDetailNote(status: PluginStatus, about: { required?: boolean; offersAgents?: boolean } = {}): string | null {
  if (about.required === true && status === 'on') return "Always on: sessions fall back to its agent, so it can't be turned off."
  if (status === 'off') {
    return about.offersAgents === true
      ? 'Its agents are hidden for new sessions in this project. Sessions already running keep going and can restart. Turn it on to use them again.'
      : 'Turn it on to set it up for this project.'
  }
  if (status === 'missing') return 'Not available on this server: it may be older than this plugin (update it), or the plugin failed to start there (see its log).'
  return null
}

/** The words beside the detail pane's switch: the switch's state and its scope. */
export function pluginSwitchLabel(status: PluginStatus, projectName: string, required = false): string {
  if (status === 'missing') return 'Not available'
  if (status === 'legacy' || (required && status === 'on')) return 'Always on'
  return `${status === 'on' ? 'On' : 'Off'} for ${projectWords(projectName)}`
}

/** A feature plugin's server half, as plugins.status reports it */
export interface InstalledServerState {
  state: 'running' | 'failed' | 'clientOnly' | 'theme'
  reason?: string
  linked: boolean
}

export type InstalledAction = 'allow' | 'retry' | 'reload'

export interface InstalledRowInfo {
  allowance: FeatureAllowance
  serverName: string
  /** Its load in this app, while not loaded */
  load?: FeatureLoadState
  server?: InstalledServerState
}

/**
 * An installed feature's row where it has no loaded entry (or needs the user): its second line and
 * its buttons. Allowing comes first (nothing else can be done for it here), then its server half's
 * failure, then its load in this app.
 */
export function installedRow(feature: InstalledFeature, info: InstalledRowInfo): { id: string; name: string; line: string; actions: InstalledAction[] } {
  const base = { id: feature.id, name: feature.name }
  const linked = info.server?.linked ? ' · linked' : ''
  const failed = info.server?.state === 'failed'
  if (info.allowance === 'notAllowed' || info.allowance === 'updated') {
    const head = info.allowance === 'notAllowed' ? `Installed on ${info.serverName || 'this server'} · not allowed in this app` : 'Updated · allow again'
    return {
      ...base,
      line: head + installedServerSuffix(info.server),
      actions: failed ? ['allow', 'retry'] : ['allow']
    }
  }
  if (failed)
    return {
      ...base,
      line: `Failed on the server: ${info.server?.reason ?? 'no reason given'}${linked}`,
      actions: ['retry']
    }
  if (info.load?.kind === 'failed')
    return {
      ...base,
      line: `Could not load in this app: ${info.load.reason}${linked}`,
      actions: ['reload']
    }
  // Stale: the server's copy changed while it loaded (it loads again by itself on the next list; Reload now).
  if (info.load?.kind === 'stale') return { ...base, line: `Changing on the server…${linked}`, actions: ['reload'] }
  if (info.load?.kind === 'loading') return { ...base, line: `Loading…${linked}`, actions: [] }
  return {
    ...base,
    line: info.allowance === 'noClient' ? `Server only${linked}` : `Installed${linked}`,
    actions: []
  }
}

/** What a row's line adds for its server half: " · linked", " · failed on the server". */
export function installedServerSuffix(server: InstalledServerState | undefined): string {
  return `${server?.linked ? ' · linked' : ''}${server?.state === 'failed' ? ' · failed on the server' : ''}`
}

/** The detail's buttons: the row's, and Retry whenever the server half failed (no duplicates). */
export function installedDetailActions(rowActions: readonly InstalledAction[], server: InstalledServerState | undefined): InstalledAction[] {
  return server?.state === 'failed' && !rowActions.includes('retry') ? [...rowActions, 'retry'] : [...rowActions]
}

/** An installed feature's detail: its version line and what its server half is doing (null: nothing to say). */
export function installedDetail(feature: InstalledFeature, server: InstalledServerState | undefined): { version: string; server: string | null } {
  const version = `${feature.version} · Installed${server?.linked ? ' · linked' : ''}`
  if (server?.state === 'running') return { version, server: 'Its server half is running.' }
  if (server?.state === 'failed')
    return {
      version,
      server: `Its server half failed: ${server.reason ?? 'no reason given'}`
    }
  return { version, server: null }
}

/**
 * The project switch of an installed feature listed in the Installed group (no loaded entry: not
 * allowed, updated, not loaded, or server only). It works whether or not the UI runs here: the
 * server runs the feature's server half for the project by the same setting. Disabled once the
 * server no longer lists it; none before its welcome.
 */
export function installedSwitchRow(feature: Pick<InstalledFeature, 'id' | 'name'>, status: PluginStatus): PluginRow {
  return {
    id: feature.id,
    name: feature.name,
    status,
    line: null,
    control: status === 'on' || status === 'off' ? 'switch' : status === 'missing' ? 'disabled' : 'none',
    dim: status !== 'on'
  }
}

/** What an installed-only feature's switch does, said in its detail (null: nothing to add). */
export function installedSwitchNote(allowance: FeatureAllowance, status: PluginStatus): string | null {
  if (status !== 'on' && status !== 'off') return null
  if (allowance === 'noClient') return 'It runs on the server only: on or off here turns it on or off for this project.'
  if (allowance === 'allowed') return 'On or off here turns its server half on or off for this project. Its UI shows here once it loads.'
  return 'On or off here turns its server half on or off for this project. Its UI also needs Allow in this app.'
}
