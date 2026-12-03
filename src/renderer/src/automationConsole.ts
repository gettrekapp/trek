// The Automations page's run consoles: each automation's run tab (a Global session the server tagged
// with a `Session.context` of kind 'automation'; a workflow run's sessions carry one of kind
// 'workflow' and are not run tabs) shows in its detail pane, not in the Global drawer. Which tab the
// page shows, and the marks its rows and the sidebar's Automations row carry. Pure (the store import
// is a type), so `node --test` imports it.
import type { SessionContext } from '../../shared/model/types'
import { sortAutomations } from './automations.ts'

type Meta = { status: string; context?: SessionContext }
type Metas = Readonly<Record<string, Meta | undefined>>
type Decisions = Readonly<Record<string, unknown>>

/** Whether the tab is an automation's run tab (its automation still there: a delete clears the context). */
export function isRunTab(meta: { context?: SessionContext } | undefined): boolean {
  return meta?.context?.kind === 'automation'
}

/** The automation's run tab, or undefined (never run, or closed). */
export function runTabOf(automationId: string, terminals: Metas): string | undefined {
  for (const [id, meta] of Object.entries(terminals)) {
    if (meta?.context?.kind === 'automation' && meta.context.automationId === automationId) return id
  }
  return undefined
}

/** The automation the page shows: the chosen one while it exists, else the list's first. */
export function shownAutomationId(automations: readonly { id: string; enabled: boolean }[] | undefined, chosen: string | null): string | undefined {
  const list = automations ?? []
  if (chosen !== null && list.some((a) => a.id === chosen)) return chosen
  return sortAutomations(list)[0]?.id
}

/** The part of the store the shown console is read from. */
export interface ConsoleState {
  projectPage: unknown
  automationChosen: string | null
  /** The page's editor is open in the detail's place (no console then); absent: closed */
  automationEditing?: boolean
  project: { automations?: readonly { id: string; enabled: boolean }[] } | null
  terminals: Metas
}

/** The run tab the Automations page shows now: the shown automation's, while the page is open on its detail; else null. */
export function consoleTab(s: ConsoleState): string | null {
  if (s.projectPage !== 'automations' || s.automationEditing) return null
  const shown = shownAutomationId(s.project?.automations, s.automationChosen)
  return (shown !== undefined && runTabOf(shown, s.terminals)) || null
}

export interface RunMarks {
  /** The run tab rang (waits on the user) */
  attention: boolean
  /** The run tab asked for a decision */
  decision: boolean
}

/** One automation's run tab's marks, for its row. */
export function runMarks(automationId: string, terminals: Metas, decisions: Decisions): RunMarks {
  const id = runTabOf(automationId, terminals)
  if (id === undefined) return { attention: false, decision: false }
  return { attention: terminals[id]?.status === 'attention', decision: Object.hasOwn(decisions, id) }
}

/** Every run tab's marks together, for the sidebar's Automations row. */
export function runFlags(terminals: Metas, decisions: Decisions): { attention: boolean; decisions: number } {
  let attention = false
  let count = 0
  for (const [id, meta] of Object.entries(terminals)) {
    if (!isRunTab(meta)) continue
    if (meta?.status === 'attention') attention = true
    if (Object.hasOwn(decisions, id)) count++
  }
  return { attention, decisions: count }
}
