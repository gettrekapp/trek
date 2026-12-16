// What plugins may read and add of a project's Trek setup (learn plugin's Suggest improvements): quick buttons,
// session types, automations, workflows and tasks. Each add runs the server's own command (project.updateSettings,
// automation.save, task.save, workflow.save), so it is checked, stored, broadcast and recorded as the app's are,
// as Trek. The commands' context is made after the plugin registry, so `dispatch` is a getter.
import { randomUUID } from 'node:crypto'
import type { PluginAddedWorkflow, PluginProjectFlow } from '../../../src/shared/plugins/server.ts'
import type { Project } from '../../../src/shared/model/types'
import type { TerminalQuickButton } from '../../../src/shared/types.ts'
import { codedError, type Outcome } from '../errors.ts'
import { prepareDraft } from '../mcp/workflowAuthoring.ts'
import { newSessionType } from '../sessions/sessionTypes.ts'
import { MAX_QUEUE_ENTRY } from '../sessions/limits.ts'

/** Runs a server command as Trek */
export type FlowDispatch = (method: string, params: Record<string, unknown>) => Outcome | Promise<Outcome>

/** A quick button's longest label (the bar's) */
export const QUICK_BUTTON_LABEL_MAX = 40

export interface FlowAccessDeps {
  projects: { require(projectId: string): Project }
  dispatch: () => FlowDispatch | undefined
  /** The timezone an automation gets without one: the server machine's */
  timezone?: () => string
}

export interface FlowAccess {
  projectFlow(projectId: string): PluginProjectFlow
  addQuickButton(projectId: string, p: { list: 'worktree' | 'global'; label: string; text: string }): Promise<{ id: string }>
  addAutomation(projectId: string, p: { name: string; prompt: string; cron: string; timezone?: string }): Promise<{ id: string }>
  addSessionType(projectId: string, p: { name: string; systemPrompt: string; initialMessage?: string }): Promise<{ id: string }>
  addTask(projectId: string, p: { title: string; details: string }): Promise<{ id: string }>
  addWorkflow(projectId: string, workflow: Record<string, unknown>): Promise<PluginAddedWorkflow>
}

const bad = (message: string): Error => codedError('BAD_REQUEST', message)
const buttons = (list: readonly TerminalQuickButton[] | undefined): { label: string; text: string }[] => (list ?? []).map(({ label, text }) => ({ label, text }))

export function createFlowAccess(deps: FlowAccessDeps): FlowAccess {
  const timezone = deps.timezone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const run = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const dispatch = deps.dispatch()
    if (!dispatch) throw codedError('TOOL_ERROR', 'The server is still starting')
    const outcome = await dispatch(method, params)
    if (!outcome.ok) throw codedError(outcome.error.code, outcome.error.message)
    return outcome.result
  }

  return {
    projectFlow(projectId) {
      const p = deps.projects.require(projectId)
      return {
        quickButtons: { worktree: buttons(p.settings.terminalButtons), global: buttons(p.settings.globalTerminalButtons) },
        sessionTypes: (p.settings.sessionTypes ?? []).map((t) => ({ name: t.name, systemPrompt: t.systemPrompt, ...(t.initialMessage ? { initialMessage: t.initialMessage } : {}) })),
        automations: (p.automations ?? []).map((a) => ({ name: a.name, cron: a.schedule.cron, enabled: a.enabled, runsWorkflow: a.workflow !== undefined })),
        workflows: (p.workflows ?? []).map((w) => ({ name: w.name, enabled: w.enabled, trigger: w.nodes.find((n) => n.kind.startsWith('trigger.'))?.kind ?? null, steps: w.nodes.length })),
        tasks: (p.tasks ?? []).filter((t) => t.completedAt === undefined && t.archivedAt === undefined).map((t) => ({ title: t.title }))
      }
    },

    async addQuickButton(projectId, b) {
      if (typeof b?.label !== 'string') throw bad('label must be a string')
      if (typeof b.text !== 'string') throw bad('text must be a string')
      const label = b.label.trim()
      if (!label || label.length > QUICK_BUTTON_LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) throw bad(`label: 1–${QUICK_BUTTON_LABEL_MAX} characters on one line`)
      if (!b.text.trim() || b.text.length > MAX_QUEUE_ENTRY) throw bad(`text: 1–${MAX_QUEUE_ENTRY} characters`)
      const key = b.list === 'global' ? 'globalTerminalButtons' : 'terminalButtons'
      const current = deps.projects.require(projectId).settings[key]
      const button: TerminalQuickButton = { id: randomUUID(), label, text: b.text }
      // Compare-and-set: a button added meanwhile from a window is not lost (CONFLICT instead)
      await run('project.updateSettings', { projectId, settings: { [key]: [...(current ?? []), button] }, expected: { [key]: current ?? null } })
      return { id: button.id }
    },

    async addAutomation(projectId, a) {
      const automation = { name: a.name, prompt: a.prompt, schedule: { cron: a.cron, tz: a.timezone ?? timezone() }, enabled: false }
      const { id } = (await run('automation.save', { projectId, automation })) as { id: string }
      return { id }
    },

    async addSessionType(projectId, t) {
      const current = deps.projects.require(projectId).settings.sessionTypes
      // Only these three fields: a plugin's object never sets more of the type (its agent, say)
      const created = newSessionType(current ?? [], { name: t?.name, systemPrompt: t?.systemPrompt, initialMessage: t?.initialMessage }, randomUUID())
      await run('project.updateSettings', { projectId, settings: { sessionTypes: [...(current ?? []), created] }, expected: { sessionTypes: current ?? null } })
      return { id: created.id }
    },

    async addTask(projectId, t) {
      const { id } = (await run('task.save', { projectId, task: { title: t.title, details: t.details } })) as { id: string }
      return { id }
    },

    async addWorkflow(projectId, raw) {
      // A new workflow, whatever it carries: no id, and stored off (prepareDraft, as an agent's save_workflow)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad('workflow must be an object')
      const { id: _id, ...rest } = raw
      const { draft } = prepareDraft(rest, undefined)
      const saved = (await run('workflow.save', { projectId, workflow: draft })) as { id: string; problems: { severity: string; message: string }[] }
      const stored = deps.projects.require(projectId).workflows?.find((w) => w.id === saved.id)
      return {
        id: saved.id,
        name: stored?.name ?? String(draft.name ?? ''),
        steps: stored?.nodes.length ?? (Array.isArray(draft.nodes) ? draft.nodes.length : 0),
        problems: saved.problems.map(({ severity, message }) => ({ severity, message }))
      }
    }
  }
}
