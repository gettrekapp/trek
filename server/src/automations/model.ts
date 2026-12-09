// Automations' input checks and the mutations the v2 methods make (server/src/automations/
// automationHandlers.ts). Pure: they take and return lists; ProjectState.apply saves them.
import type { Automation, AutomationWorkflow, Project } from '../../../src/shared/model/types'
import { isTriggerKind, triggerNeedsWorktree } from '../../../src/shared/workflows/registry.ts'
import { checkRunInputs } from '../workflows/engine.ts'
import { CronError, minGapOk, nextSlot, parseCron, validTimeZone } from '../../../src/shared/cron.ts'
import { sanitizeAgentSelection, type AgentLookup } from '../../../src/shared/agents/selection.ts'
import type { LlmSelection } from '../../../src/shared/providers/types'
import { codedError } from '../errors.ts'
import { isRecord, requireBoolean } from '../validate.ts'

export const MAX_AUTOMATIONS = 50
export const MAX_AUTOMATION_NAME = 80
export const MAX_AUTOMATION_PROMPT = 20_000

const bad = (message: string): Error => codedError('BAD_REQUEST', message)

/**
 * A checked `automation.save` input: `llm` absent means the project's Global agent. `workflow`: undefined keeps the
 * stored one, null makes it a prompt automation (its shape is checked here; whether the project has the workflow, by
 * the handler, which has the project: checkWorkflowChoice).
 */
export interface CheckedInput {
  id?: string
  name: string
  prompt: string
  schedule: { cron: string; tz: string }
  enabled: boolean
  llm?: LlmSelection
  workflow?: AutomationWorkflow | null
}

/** The shape of `automation.workflow`: { workflowId, worktree?: { repoId, branch }, inputs? } */
export function checkWorkflowShape(raw: unknown): AutomationWorkflow {
  if (!isRecord(raw)) throw bad('automation.workflow must be an object')
  if (typeof raw.workflowId !== 'string' || raw.workflowId === '') throw bad('automation.workflow.workflowId must be a non-empty string')
  const out: AutomationWorkflow = { workflowId: raw.workflowId }
  if (raw.worktree !== undefined && raw.worktree !== null) {
    const w = raw.worktree
    if (!isRecord(w) || typeof w.repoId !== 'string' || w.repoId === '' || typeof w.branch !== 'string' || w.branch.trim() === '') {
      throw bad('automation.workflow.worktree must be { repoId, branch }')
    }
    out.worktree = { repoId: w.repoId, branch: w.branch.trim() }
  }
  if (raw.inputs !== undefined && raw.inputs !== null) {
    if (!isRecord(raw.inputs)) throw bad('automation.workflow.inputs must be an object')
    if (Object.keys(raw.inputs).length > 0) out.inputs = { ...raw.inputs }
  }
  return out
}

export function checkSchedule(raw: unknown, now: number): { cron: string; tz: string } {
  if (!isRecord(raw)) throw bad('automation.schedule must be an object')
  const { cron, tz } = raw
  if (typeof cron !== 'string') throw bad('automation.schedule.cron must be a string')
  if (typeof tz !== 'string' || !validTimeZone(tz)) throw bad('automation.schedule.tz must be an IANA timezone, e.g. America/New_York')
  let spec
  try {
    spec = parseCron(cron)
  } catch (err) {
    throw bad(`automation.schedule.cron: ${err instanceof CronError ? err.message : String(err)}`)
  }
  if (nextSlot(spec, tz, now) === undefined) throw bad('automation.schedule.cron never matches a date')
  if (!minGapOk(spec, tz, now)) throw bad('automation.schedule.cron must not run more often than every 5 minutes')
  return { cron: cron.trim().split(/\s+/).join(' '), tz }
}

/**
 * `storedLlm`: the stored automation's agent, by id (an update). An agent unchanged from it isn't held
 * to the server's agents (plugins A1b): an automation whose agent's plugin is gone stays editable,
 * to disable it, say. Its runs fail meanwhile.
 */
export function checkInput(
  raw: unknown,
  now: number,
  agents: AgentLookup,
  storedLlm?: (id: string) => LlmSelection | undefined,
  storedWorkflow?: (id: string) => AutomationWorkflow | undefined
): CheckedInput {
  if (!isRecord(raw)) throw bad('automation must be an object')
  const out: CheckedInput = { name: '', prompt: '', schedule: { cron: '', tz: '' }, enabled: false }
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id === '') throw bad('automation.id must be a non-empty string')
    out.id = raw.id
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') throw bad('automation.name must not be empty')
  const name = raw.name.trim()
  if (name.length > MAX_AUTOMATION_NAME) throw bad(`automation.name must be at most ${MAX_AUTOMATION_NAME} characters`)
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) throw bad('automation.name must not contain control characters')
  out.name = name
  // A workflow automation sends no prompt: it may be empty (or absent). undefined: the stored choice stands
  if (raw.workflow === null) out.workflow = null
  else if (raw.workflow !== undefined) out.workflow = checkWorkflowShape(raw.workflow)
  const runsWorkflow = out.workflow ? true : out.workflow === null ? false : out.id !== undefined && storedWorkflow?.(out.id) !== undefined
  const rawPrompt = runsWorkflow && (raw.prompt === undefined || raw.prompt === null) ? '' : raw.prompt
  if (typeof rawPrompt !== 'string' || (!runsWorkflow && rawPrompt.trim() === '')) throw bad('automation.prompt must not be empty')
  const prompt = rawPrompt.trim()
  if (prompt.length > MAX_AUTOMATION_PROMPT) throw bad(`automation.prompt must be at most ${MAX_AUTOMATION_PROMPT} characters`)
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) throw bad('automation.prompt must not contain control characters')
  out.prompt = prompt
  out.schedule = checkSchedule(raw.schedule, now)
  out.enabled = requireBoolean(raw.enabled, 'automation.enabled')
  // A workflow automation has no agent of its own: its workflow's steps choose theirs
  if (!runsWorkflow && raw.llm !== undefined && raw.llm !== null) {
    // sanitizeAgentSelection turns an unknown agent into the default one: refuse it instead (as session.start does).
    const stored = out.id === undefined ? undefined : storedLlm?.(out.id)?.provider
    const unchanged = isRecord(raw.llm) && typeof raw.llm.provider === 'string' && raw.llm.provider === stored
    if (!isRecord(raw.llm) || typeof raw.llm.provider !== 'string' || (!unchanged && !agents.has(raw.llm.provider))) throw bad('automation.llm.provider must be a known provider')
    const llm: LlmSelection | undefined = sanitizeAgentSelection(raw.llm, (id) => (unchanged && id === stored) || agents.has(id))
    if (!llm) throw bad('automation.llm must be an LLM selection')
    if (!unchanged && !agents.facts(llm.provider).capabilities.mcp) throw bad('automation.llm.provider must be an agent that can use Trek’s tools (MCP)')
    out.llm = llm
  }
  return out
}

/** Creates (no id) or updates one. A schedule change or a re-enable restarts the clock: nothing counts as missed. */
export function saveAutomation(list: readonly Automation[], input: CheckedInput, now: number, newId: () => string): { list: Automation[]; id: string } {
  const { id, llm, workflow, ...fields } = input
  if (id === undefined) {
    if (list.length >= MAX_AUTOMATIONS) throw codedError('CAPACITY', `a project holds at most ${MAX_AUTOMATIONS} automations`)
    const created: Automation = { id: newId(), ...fields, ...(llm && !workflow ? { llm } : {}), ...(workflow ? { workflow } : {}), createdAt: now, lastSlot: now, history: [] }
    return { list: [...list, created], id: created.id }
  }
  const i = list.findIndex((a) => a.id === id)
  if (i < 0) throw codedError('NOT_FOUND', `No automation with id "${id}"`)
  const prev = list[i]
  const next: Automation = { ...prev, ...fields }
  if (workflow) next.workflow = workflow
  else if (workflow === null) delete next.workflow
  if (llm && !next.workflow) next.llm = llm
  else delete next.llm
  const scheduleChanged = prev.schedule.cron !== fields.schedule.cron || prev.schedule.tz !== fields.schedule.tz
  if (scheduleChanged || (!prev.enabled && fields.enabled)) {
    next.lastSlot = now
    delete next.missed
  }
  if (!fields.enabled) delete next.missed
  return { list: list.map((a, j) => (j === i ? next : a)), id }
}

export function deleteAutomation(list: readonly Automation[], id: string): Automation[] {
  if (!list.some((a) => a.id === id)) throw codedError('NOT_FOUND', `No automation with id "${id}"`)
  return list.filter((a) => a.id !== id)
}

/** Clears `missed` on the given ids; `cleared` lists those that had one. */
export function clearMissed(list: readonly Automation[], ids: readonly string[]): { list: Automation[]; cleared: string[] } {
  const wanted = new Set(ids)
  const cleared: string[] = []
  const out = list.map((a) => {
    if (!wanted.has(a.id) || !a.missed) return a
    cleared.push(a.id)
    const { missed: _missed, ...rest } = a
    return rest
  })
  return { list: out, cleared }
}

/**
 * The project side of a workflow automation's save (automation.save, holding the project): the workflow is one of
 * the project's and is Run by hand; its worktree (repository + branch) is given when its trigger needs one, and is
 * of one of the project's repositories; its inputs are what a run of it takes now (checkRunInputs). A workflow that
 * is off, or later changes, still saves: its runs fail, recorded, until it is fixed (as a deleted agent's do).
 */
export function checkWorkflowChoice(project: Pick<Project, 'workflows' | 'repositories'>, w: AutomationWorkflow): AutomationWorkflow {
  const workflow = (project.workflows ?? []).find((x) => x.id === w.workflowId)
  if (!workflow) throw bad(`automation.workflow: no workflow with id "${w.workflowId}" in this project`)
  const trigger = workflow.nodes.find((n) => isTriggerKind(n.kind))
  if (trigger?.kind !== 'trigger.manual') throw bad(`automation.workflow: ${workflow.name} is not a Run by hand workflow`)
  const out: AutomationWorkflow = { workflowId: w.workflowId }
  if (w.worktree) {
    const wt = w.worktree
    if (!project.repositories.some((r) => r.id === wt.repoId)) throw bad(`automation.workflow.worktree: no repository with id "${wt.repoId}"`)
    out.worktree = { ...wt }
  } else if (triggerNeedsWorktree(trigger)) {
    throw bad(`automation.workflow: ${workflow.name} runs on a worktree; choose one`)
  }
  let inputs: Record<string, unknown>
  try {
    inputs = checkRunInputs(workflow.inputs, w.inputs ?? {})
  } catch (err) {
    throw bad(`automation.workflow.inputs: ${(err as Error).message}`)
  }
  const given = Object.fromEntries(Object.entries(inputs).filter(([, v]) => v !== null))
  if (Object.keys(given).length > 0) out.inputs = given
  return out
}
