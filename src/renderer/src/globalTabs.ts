// Which Global tabs the drawer shows: every tab but an automation's run tab (`Session.context`),
// which shows on the Automations page instead (automationConsole.ts). Pure (the store import is a
// type), so `node --test` imports it.
import { isRunTab } from './automationConsole.ts'
import type { PendingDecision, TerminalMeta } from './store'

type Metas = Readonly<Record<string, TerminalMeta | undefined>>

/** The drawer's tabs, in tab order: the normal ones. */
export function drawerTabs(order: readonly string[], terminals: Metas): string[] {
  return order.filter((id) => terminals[id] && !isRunTab(terminals[id]))
}

/** Whether there is a normal tab: the drawer starts a first one when there is none, whatever the automations have. */
export function hasNormalTabs(order: readonly string[], terminals: Metas): boolean {
  return drawerTabs(order, terminals).length > 0
}

/** Whether the tab is one the drawer shows. */
export function isDrawerTab(id: string | undefined, terminals: Metas): id is string {
  return id !== undefined && !!terminals[id] && !isRunTab(terminals[id])
}

/** The tab `step` away from the active one within the drawer's tabs, wrapping. */
export function cycleTabs(ids: readonly string[], activeId: string | undefined, step: -1 | 1): string | undefined {
  if (ids.length === 0) return undefined
  const index = activeId === undefined ? -1 : ids.indexOf(activeId)
  if (index < 0) return ids[step > 0 ? 0 : ids.length - 1]
  return ids[(index + step + ids.length) % ids.length]
}

export interface DrawerFlags {
  count: number
  /** A tab rang (waits on the user) */
  attention: boolean
  /** Open decisions of the tabs */
  decisions: number
}

/** The drawer's tabs, and whether any needs the user, for its bar. Run tabs count on the Automations page instead. */
export function drawerFlags(
  order: readonly string[],
  terminals: Metas,
  decisions: Readonly<Record<string, PendingDecision | undefined>>
): DrawerFlags {
  const out: DrawerFlags = { count: 0, attention: false, decisions: 0 }
  for (const id of drawerTabs(order, terminals)) {
    out.count++
    if (terminals[id]?.status === 'attention') out.attention = true
    if (decisions[id]) out.decisions++
  }
  return out
}
