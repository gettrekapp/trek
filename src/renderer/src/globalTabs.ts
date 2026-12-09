// Which Global tabs the drawer shows: every tab but an automation's run tab (`Session.context` of
// kind 'automation'), which shows on the Automations page instead (automationConsole.ts). A workflow
// run's session (kind 'workflow') is a normal tab here. Pure (the store import is a type), so
// `node --test` imports it.
import { isRunTab } from './automationConsole.ts'
import type { PendingDecision, TerminalMeta } from './store'

type Metas = Readonly<Record<string, TerminalMeta | undefined>>

/** The drawer's tabs, in tab order: the normal ones. */
export function drawerTabs(order: readonly string[], terminals: Metas): string[] {
  return order.filter((id) => terminals[id] && !isRunTab(terminals[id]))
}

/** Whether the tab is one the drawer shows. */
export function isDrawerTab(id: string | undefined, terminals: Metas): id is string {
  return id !== undefined && !!terminals[id] && !isRunTab(terminals[id])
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
