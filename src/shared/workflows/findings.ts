// src/shared/workflows/findings.ts — W7b: what a run's agents reported (report_finding), read the same way by the server (a
// step's `findings` output, Work through findings, get_workflow_run), the desktop's run view and the phone. Pure and
// dependency-free beyond the model and the property types, so the phone imports it (scripts/sharedForMobile.test.mjs).
import type { Finding, FindingInput, FindingSeverity, PropertyType, StepRecord, WorkflowRun } from '../model/workflows.ts'
import { FINDING_SEVERITIES, MAX_FINDING_DETAIL, MAX_FINDING_FILE, MAX_FINDING_TITLE } from '../model/workflows.ts'
import { T } from './properties.ts'

/** One finding as a step's `findings.items` lists it: no ids; what the agent didn't give is '' (line: null) */
export interface FindingItem {
  severity: FindingSeverity
  title: string
  detail: string
  file: string
  line: number | null
  agent: string
}

/** A step's `findings` output */
export interface Findings {
  critical: number
  important: number
  minor: number
  total: number
  items: FindingItem[]
}

/** The kinds whose agents' findings are a step output */
export const FINDING_STEPS: readonly string[] = ['action.startAgent', 'action.startAgents']

/** W8: the paragraph added to the first message of an agent whose findings the workflow uses */
export function findingsNote(workflowName: string): string {
  return `This session was started by the workflow "${workflowName}". Report each problem you find with the report_finding tool (pass your $TREK_TERMINAL_ID), one call per problem, as well as anything else you were asked to write.`
}

const RANK: Record<FindingSeverity, number> = { critical: 0, important: 1, minor: 2 }
export const SEVERITY_LABEL: Record<FindingSeverity, string> = { critical: 'Critical', important: 'Important', minor: 'Minor' }

const FINDING_ITEM_TYPE: PropertyType = T.object({
  severity: T.enumOf([...FINDING_SEVERITIES]), title: T.string, detail: T.string, file: T.string, line: T.nullable(T.number), agent: T.string
})
/** `steps.<id>.findings` of a Start agent or Start agents step */
export const FINDINGS_TYPE: PropertyType = T.object({ critical: T.number, important: T.number, minor: T.number, total: T.number, items: T.list(FINDING_ITEM_TYPE) })
/** `finding.*` in Work through findings' prompt: all text ('' when the agent gave none), so a hole never fails the step */
const FINDING_TYPE: PropertyType = T.object({
  severity: T.enumOf([...FINDING_SEVERITIES]), title: T.string, detail: T.string, file: T.string, line: T.string, location: T.string, agent: T.string
})

/** A scope with `finding` added (Work through findings' prompt) */
export function withFinding(scope: PropertyType): PropertyType {
  return scope.kind === 'object' ? { ...scope, fields: { ...scope.fields, finding: FINDING_TYPE } } : scope
}

const isSeverity = (v: unknown): v is FindingSeverity => typeof v === 'string' && (FINDING_SEVERITIES as readonly string[]).includes(v)

/** The run's findings in report order, malformed ones left out */
function runFindings(run: Partial<Pick<WorkflowRun, 'findings'>>): Finding[] {
  const list = Array.isArray(run.findings) ? run.findings : []
  return list.filter((f) => !!f && typeof f === 'object' && typeof f.nodeId === 'string' && Number.isInteger(f.pass) && f.pass >= 0 && isSeverity(f.severity) && typeof f.title === 'string')
}

/** Most severe first, then in the order given (a stable sort) */
function bySeverity(list: readonly Finding[]): Finding[] {
  return [...list].sort((a, b) => RANK[a.severity] - RANK[b.severity])
}

function itemOf(f: Finding): FindingItem {
  return { severity: f.severity, title: f.title, detail: f.detail ?? '', file: f.file ?? '', line: typeof f.line === 'number' ? f.line : null, agent: f.agent }
}

function summary(list: readonly Finding[]): Findings {
  const count = (s: FindingSeverity): number => list.filter((f) => f.severity === s).length
  return { critical: count('critical'), important: count('important'), minor: count('minor'), total: list.length, items: bySeverity(list).map(itemOf) }
}

/** The findings reported from the sessions of the step record at `index` (that record's pass) */
export function findingsAt(run: Partial<Pick<WorkflowRun, 'findings'>> & Pick<WorkflowRun, 'steps'>, index: number): Findings {
  const nodeId = run.steps[index]?.nodeId
  return summary(runFindings(run).filter((f) => f.pass === index && f.nodeId === nodeId))
}

/** A node's latest pass: its last live record's index (run handling: a set-aside record no longer counts), -1 when it has none */
function latestPass(run: Pick<WorkflowRun, 'steps'>, nodeId: string): number {
  for (let i = run.steps.length - 1; i >= 0; i--) if (run.steps[i].nodeId === nodeId && !run.steps[i].setAside) return i
  return -1
}

/**
 * What Work through findings works through: the findings of `from`'s latest passes with one of `severities`, reported no
 * later than `upTo` (the step's start, so a later report can't shift its place), most severe first, then in report order
 */
export function findingsToWork(run: Partial<Pick<WorkflowRun, 'findings'>> & Pick<WorkflowRun, 'steps'>, from: readonly string[], severities: readonly string[], upTo: number): Finding[] {
  const passes = new Set(from.map((id) => `${id}\n${latestPass(run, id)}`))
  return bySeverity(runFindings(run).filter((f) => passes.has(`${f.nodeId}\n${f.pass}`) && severities.includes(f.severity) && f.at <= upTo))
}

/** `file:line`, `file`, or '' */
export function findingLocation(f: { file?: string; line?: number | null }): string {
  if (!f.file) return ''
  return typeof f.line === 'number' ? `${f.file}:${f.line}` : f.file
}

/** The `finding.*` values of Work through findings' prompt */
export function findingValues(f: Finding): Record<string, string> {
  return {
    severity: f.severity, title: f.title, detail: f.detail ?? '', file: f.file ?? '', line: typeof f.line === 'number' ? String(f.line) : '',
    location: findingLocation(f), agent: f.agent
  }
}

/** "2 critical, 1 important" (severities with none left out); '' with none at all */
export function findingsCountText(f: Pick<Findings, FindingSeverity>): string {
  return FINDING_SEVERITIES.filter((s) => f[s] > 0).map((s) => `${f[s]} ${s}`).join(', ')
}

export interface FindingGroup {
  severity: FindingSeverity
  label: string
  items: FindingItem[]
}

/** A step's findings by severity, most severe first; severities with none left out */
export function findingGroups(f: Findings): FindingGroup[] {
  return FINDING_SEVERITIES.map((severity) => ({ severity, label: SEVERITY_LABEL[severity], items: f.items.filter((i) => i.severity === severity) })).filter((g) => g.items.length > 0)
}

/** Work through findings' label: "fixing 3 of 7" while it goes on, "fixed 5 of 7" once ended, "no findings"; '' for another kind */
export function fixedLabel(step: Pick<StepRecord, 'kind' | 'status' | 'outputs' | 'progress'>): string {
  if (step.kind !== 'action.workFindings') return ''
  const total = step.progress?.total ?? (typeof step.outputs?.total === 'number' ? step.outputs.total : undefined)
  if (total === undefined) return ''
  if (total === 0) return step.status === 'succeeded' ? 'no findings' : ''
  if ((step.status === 'running' || step.status === 'waiting') && step.progress) return `fixing ${Math.min(step.progress.index + 1, total)} of ${total}`
  const done = typeof step.outputs?.done === 'number' ? step.outputs.done : (step.progress?.index ?? 0)
  return `fixed ${done} of ${total}`
}

const chars = (text: string): number => Array.from(text).length

/** report_finding's arguments, checked (PROTOCOL.md "Findings"): the finding's own fields, or the refusal's message */
export function checkFindingInput(args: Record<string, unknown>): { ok: true; value: FindingInput } | { ok: false; message: string } {
  const no = (message: string): { ok: false; message: string } => ({ ok: false, message })
  if (!isSeverity(args.severity)) return no('severity must be critical, important or minor')
  const title = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim() : ''
  if (title === '') return no('title is required')
  if (chars(title) > MAX_FINDING_TITLE) return no(`title is longer than ${MAX_FINDING_TITLE} characters`)
  if (args.detail !== undefined && args.detail !== null && typeof args.detail !== 'string') return no('detail must be text')
  const detail = typeof args.detail === 'string' ? args.detail.trim() : ''
  if (chars(detail) > MAX_FINDING_DETAIL) return no(`detail is longer than ${MAX_FINDING_DETAIL} characters`)
  if (args.file !== undefined && args.file !== null && typeof args.file !== 'string') return no('file must be text')
  const file = typeof args.file === 'string' ? args.file.trim() : ''
  if (chars(file) > MAX_FINDING_FILE) return no(`file is longer than ${MAX_FINDING_FILE} characters`)
  const line = args.line
  if (line !== undefined && line !== null && !(Number.isSafeInteger(line) && (line as number) >= 1)) return no('line must be a whole number from 1')
  return {
    ok: true,
    value: { severity: args.severity, title, ...(detail ? { detail } : {}), ...(file ? { file } : {}), ...(typeof line === 'number' ? { line } : {}) }
  }
}
