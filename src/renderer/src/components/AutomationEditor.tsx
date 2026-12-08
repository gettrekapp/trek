import { useMemo, useState } from 'react'
import type { Automation, AutomationInput } from '../../../shared/model/types'
import {
  HOUR_STEPS,
  MINUTE_STEPS,
  WEEKDAY_NAMES,
  cronFromPicker,
  describeCron,
  formatWall,
  nextSlots,
  parseCron,
  pickerFromCron,
  type SchedulePicker
} from '../../../shared/cron'
import { getBackend } from '../backend'
import { automationBranchChoices, automationWorkflowChoices, branchKey, chooseScheduleKind, cronOnly } from '../automations'
import { mergedWorktrees, useAppStore } from '../store'
import { useFeatures } from '../useFeatures'
import { runFormFrom, runInputsFrom, triggerOf, type RunForm } from '../workflows'
import { triggerNeedsWorktree } from '../../../shared/workflows/registry.ts'
import { WorkflowInputFields } from './WorkflowInputFields'
import { LlmPicker } from './LlmPicker'
import { AgentNote } from './AgentBits'
import { useAgentCatalog } from '../agents'
import { globalStart } from '../../../shared/agents/catalog.ts'

interface Props {
  /** Absent: a new automation */
  automation?: Automation
  /** The editor closes: after a save with the automation's id, after a delete, or cancelled with neither */
  onDone: (result?: { saved?: string; deleted?: true }) => void
}

const DEFAULT_PICKER: SchedulePicker = { kind: 'daily', hour: 9, minute: 0 }
const localTz = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const pad = (n: number): string => String(n).padStart(2, '0')

/** "HH:MM" ⇄ hour and minute for an <input type="time">. */
function timeValue(p: { hour: number; minute: number }): string {
  return `${pad(p.hour)}:${pad(p.minute)}`
}
function parseTime(value: string): { hour: number; minute: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value)
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null
}

const SCHEDULE_KINDS: { kind: SchedulePicker['kind'] | 'cron'; label: string }[] = [
  { kind: 'minutes', label: 'Minutes' },
  { kind: 'hours', label: 'Hours' },
  { kind: 'daily', label: 'Daily' },
  { kind: 'weekly', label: 'Weekly' },
  { kind: 'cron', label: 'Cron' }
]

/**
 * Name, what it does (a prompt for an agent, or with automationWorkflows a run of a Run by hand workflow on a branch's
 * worktree with its inputs), schedule (one of the picker's kinds, or cron) with its timezone, and agent; Save / Cancel /
 * Delete. Shown in the Automations page's detail pane.
 */
export function AutomationEditor({ automation, onDone }: Props): React.JSX.Element {
  const [name, setName] = useState(automation?.name ?? '')
  const [prompt, setPrompt] = useState(automation?.prompt ?? '')
  const initialCron = automation?.schedule.cron ?? cronFromPicker(DEFAULT_PICKER)
  const [picker, setPicker] = useState<SchedulePicker>(pickerFromCron(initialCron) ?? DEFAULT_PICKER)
  const [advanced, setAdvanced] = useState(automation ? pickerFromCron(initialCron) === null : false)
  const [cron, setCron] = useState(initialCron)
  const [tz, setTz] = useState(automation?.schedule.tz ?? localTz())
  // On or off is the list's switch: the editor keeps what the automation has, and a new one starts on.
  const enabled = automation?.enabled ?? true
  const [llm, setLlm] = useState(automation?.llm)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const offline = useAppStore((s) => s.serverOffline)
  // An automation runs in a Global session: only agents with Trek's tools.
  const catalog = useAgentCatalog()
  const serverDefault = useAppStore((s) => s.serverAgents?.llmDefault)
  // Run a workflow: a Run by hand workflow, the branch its runs go on, its inputs
  const features = useFeatures()
  const canRunWorkflows = features.automationWorkflows && features.workflows
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const [does, setDoes] = useState<'prompt' | 'workflow'>(automation?.workflow ? 'workflow' : 'prompt')
  const workflows = automationWorkflowChoices(project?.workflows)
  const [workflowId, setWorkflowId] = useState(automation?.workflow?.workflowId ?? workflows[0]?.id ?? '')
  const workflow = project?.workflows?.find((w) => w.id === workflowId)
  const trigger = workflow ? triggerOf(workflow) : undefined
  const needsWorktree = trigger !== undefined && triggerNeedsWorktree(trigger)
  const branches = project ? automationBranchChoices(mergedWorktrees(project, hostWorktrees), project.repositories, automation?.workflow?.worktree) : []
  // '' is no worktree (only for a workflow that allows runs without one)
  const [branchPick, setBranch] = useState<string | null>(() => (automation?.workflow ? (automation.workflow.worktree ? branchKey(automation.workflow.worktree) : '') : null))
  // What the select shows is what Save sends: the pick while it is still offered, else the first choice (the worktrees
  // may load after the editor opens)
  const offered = (key: string | null): key is string => key !== null && (branches.some((b) => b.key === key) || (key === '' && !needsWorktree))
  const branch = offered(branchPick) ? branchPick : needsWorktree ? (branches[0]?.key ?? '') : ''
  /** The saved workflow, when the list no longer offers it (deleted, or no longer Run by hand) */
  const unlisted = workflowId !== '' && !workflows.some((w) => w.id === workflowId)
  const [form, setForm] = useState<RunForm>(() => runFormFrom(workflow?.inputs ?? [], automation?.workflow?.inputs))
  const [inputErrors, setInputErrors] = useState<Record<string, string>>({})
  const pickWorkflow = (id: string): void => {
    setWorkflowId(id)
    const next = project?.workflows?.find((w) => w.id === id)
    // The saved inputs again when the saved workflow is picked back
    setForm(runFormFrom(next?.inputs ?? [], id === automation?.workflow?.workflowId ? automation.workflow.inputs : undefined))
    setInputErrors({})
  }
  const runsWorkflow = canRunWorkflows && does === 'workflow'

  const effectiveCron = advanced ? cron : cronFromPicker(picker)
  const preview = useMemo(() => {
    if (!advanced && picker.kind === 'weekly' && picker.days.length === 0) return 'Pick at least one day'
    try {
      return nextSlots(parseCron(effectiveCron), tz, Date.now(), 3).map((t) => formatWall(t, tz, true))
    } catch (err) {
      return (err as Error).message
    }
  }, [effectiveCron, tz, advanced, picker])

  const cronInvalid = typeof preview === 'string'
  const noDays = !advanced && picker.kind === 'weekly' && picker.days.length === 0

  /** The schedule's kind as the row of choices shows it: one of the picker's, or cron. */
  const kind: SchedulePicker['kind'] | 'cron' = advanced ? 'cron' : picker.kind
  const onlyCron = cronOnly(advanced, cron)
  const chooseKind = (next: SchedulePicker['kind'] | 'cron'): void => {
    const to = chooseScheduleKind({ advanced, cron, picker }, next)
    setAdvanced(to.advanced)
    setCron(to.cron)
    setPicker(to.picker)
  }

  const save = async (): Promise<void> => {
    let choice: AutomationInput['workflow']
    if (runsWorkflow) {
      if (!workflow) return setError('Choose a workflow')
      const { inputs, errors: found } = runInputsFrom(form, workflow.inputs)
      setInputErrors(found)
      if (Object.keys(found).length > 0) return
      const picked = branches.find((b) => b.key === branch)
      if (needsWorktree && !picked) return setError(`${workflow.name} runs on a worktree: choose its branch`)
      if (unlisted) return setError(`${workflow.name} is not a Run by hand workflow any more: choose another`)
      choice = { workflowId: workflow.id, ...(picked ? { worktree: { repoId: picked.repoId, branch: picked.branch } } : {}), ...(Object.keys(inputs).length > 0 ? { inputs } : {}) }
    } else if (canRunWorkflows) choice = null
    setBusy(true)
    setError(null)
    const input: AutomationInput = {
      ...(automation ? { id: automation.id } : {}),
      name,
      prompt,
      schedule: { cron: effectiveCron, tz },
      enabled,
      llm: runsWorkflow ? null : (llm ?? null),
      // Without the capability the server keeps what the automation has (absent)
      ...(choice !== undefined ? { workflow: choice } : {})
    }
    const backend = getBackend()
    try {
      onDone({ saved: await backend.automations.save(input) })
    } catch (err) {
      setError(backend.errors.inline(err))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!automation || busy) return
    setBusy(true)
    const backend = getBackend()
    try {
      await backend.automations.remove(automation.id)
      onDone({ deleted: true })
    } catch (err) {
      setError(backend.errors.inline(err))
    } finally {
      setBusy(false)
    }
  }

  const time = picker.kind === 'daily' || picker.kind === 'weekly' ? timeValue(picker) : '09:00'
  return (
    <div className="automation-editor">
      <h2>{automation ? 'Edit automation' : 'New automation'}</h2>
      {error && <div className="error">{error}</div>}
      <label className="settings-row">
        <span className="settings-name">Name</span>
        <input type="text" value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} />
      </label>
      {canRunWorkflows && (
        <div className="settings-row">
          <span className="settings-name">Does</span>
          <div className="automation-kinds" role="radiogroup" aria-label="Does">
            {(
              [
                ['prompt', 'Send a prompt'],
                ['workflow', 'Run a workflow']
              ] as const
            ).map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={does === value} className={does === value ? 'active' : ''} onClick={() => setDoes(value)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {runsWorkflow ? (
        <>
          <label className="settings-row">
            <span className="settings-name">Workflow</span>
            {workflows.length === 0 ? (
              <span className="muted">No Run by hand workflow yet: make one on the Workflows page.</span>
            ) : (
              <select aria-label="Workflow" value={workflowId} onChange={(e) => pickWorkflow(e.target.value)}>
                {(unlisted || workflowId === '') && <option value={workflowId}>{workflowId === '' ? 'Choose…' : workflow ? `${workflow.name} (not Run by hand)` : 'A deleted workflow'}</option>}
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                    {w.enabled ? '' : ' (off)'}
                  </option>
                ))}
              </select>
            )}
          </label>
          {workflow && (
            <label className="settings-row">
              <span className="settings-name">Branch</span>
              <select aria-label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
                {!needsWorktree && <option value="">No worktree</option>}
                {needsWorktree && branches.length === 0 && <option value="">No worktree has a branch checked out</option>}
                {branches.map((b) => (
                  <option key={b.key} value={b.key}>
                    {b.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {workflow && branch !== '' && <div className="automation-preview muted">Each run goes on the worktree that has this branch checked out then.</div>}
          {workflow && workflow.inputs.length > 0 && (
            <div className="settings-row automation-workflow-fields">
              <span className="settings-name">Inputs</span>
              <div className="workflow-run-fields">
                <WorkflowInputFields
                  inputs={workflow.inputs}
                  form={form}
                  errors={inputErrors}
                  onChange={(key, value) => setForm((f) => ({ ...f, [key]: value }))}
                />
              </div>
            </div>
          )}
          {workflow && !workflow.enabled && <div className="automation-preview error-text">{workflow.name} is off: its runs fail until it is turned on.</div>}
        </>
      ) : (
        <label className="settings-row">
          <span className="settings-name">Prompt</span>
          <textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What the Global agent should do on each run" />
        </label>
      )}
      <div className="settings-row">
        <span className="settings-name">Schedule</span>
        <div className="automation-schedule-fields">
          <div className="automation-kinds" role="radiogroup" aria-label="Repeats">
            {SCHEDULE_KINDS.map((k) => {
              const blocked = k.kind !== 'cron' && onlyCron
              return (
                <button
                  key={k.kind}
                  type="button"
                  role="radio"
                  aria-checked={kind === k.kind}
                  className={kind === k.kind ? 'active' : ''}
                  disabled={blocked}
                  title={blocked ? 'This schedule can only be edited as cron' : undefined}
                  onClick={() => chooseKind(k.kind)}
                >
                  {k.label}
                </button>
              )
            })}
          </div>
          <div className="automation-picker">
            {advanced && <input type="text" className="automation-cron" aria-label="Cron line" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="m h dom mon dow" />}
            {!advanced && picker.kind === 'minutes' && (
              <select aria-label="Every" value={picker.every} onChange={(e) => setPicker({ kind: 'minutes', every: Number(e.target.value) })}>
                {MINUTE_STEPS.map((n) => <option key={n} value={n}>{n} minutes</option>)}
              </select>
            )}
            {!advanced && picker.kind === 'hours' && (
              <>
                <select aria-label="Every" value={picker.every} onChange={(e) => setPicker({ ...picker, every: Number(e.target.value) })}>
                  {HOUR_STEPS.map((n) => <option key={n} value={n}>{n === 1 ? 'hour' : `${n} hours`}</option>)}
                </select>
                <span>at minute</span>
                <input type="number" aria-label="Minute" min={0} max={59} value={picker.minute} onChange={(e) => setPicker({ ...picker, minute: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} />
              </>
            )}
            {!advanced && picker.kind === 'weekly' && (
              <span className="automation-days" role="group" aria-label="Days">
                {WEEKDAY_NAMES.map((label, day) => {
                  const on = picker.days.includes(day)
                  return (
                    <button key={day} type="button" aria-pressed={on} className={on ? 'active' : ''} onClick={() => setPicker({ ...picker, days: on ? picker.days.filter((d) => d !== day) : [...picker.days, day] })}>
                      {label}
                    </button>
                  )
                })}
              </span>
            )}
            {!advanced && (picker.kind === 'daily' || picker.kind === 'weekly') && (
              <input
                type="time"
                aria-label="Time"
                value={time}
                onChange={(e) => {
                  const t = parseTime(e.target.value)
                  if (t) setPicker({ ...picker, ...t })
                }}
              />
            )}
            <label className="automation-tz-field">
              <span>in</span>
              <input type="text" className="automation-tz" aria-label="Timezone" value={tz} onChange={(e) => setTz(e.target.value.trim())} />
            </label>
          </div>
        </div>
      </div>
      {/* A string is what is wrong with the schedule, not a preview of it. */}
      <div className={`automation-preview ${cronInvalid ? 'error-text' : 'muted'}`}>
        {typeof preview === 'string' ? preview : `${describeCron(effectiveCron)} (${tz}). ${preview.length ? `Next runs: ${preview.join(' · ')}` : 'Never runs'}`}
      </div>
      {!runsWorkflow && (
        <div className="settings-row">
          <span className="settings-name">Agent</span>
          <label className="llm-inline-check">
            <input type="checkbox" checked={!llm} onChange={(e) => setLlm(e.target.checked ? undefined : globalStart(serverDefault, catalog))} />
            The project&apos;s Global agent
          </label>
          {llm && <LlmPicker value={llm} onChange={setLlm} catalog={catalog} offer={(a) => a.capabilities.mcp} />}
          <AgentNote llm={llm} />
        </div>
      )}
      <div className="modal-footer automation-footer">
        {automation &&
          (confirmDelete ? (
            <>
              <span>Delete “{automation.name}”?</span>
              <button className="danger-button" disabled={busy || offline} onClick={() => void remove()}>Delete</button>
              <button onClick={() => setConfirmDelete(false)}>Keep</button>
            </>
          ) : (
            <button className="danger-button" onClick={() => setConfirmDelete(true)}>Delete…</button>
          ))}
        <span className="spacer" />
        <button onClick={() => onDone()}>Cancel</button>
        <button className="primary primary-action" disabled={busy || offline || !name.trim() || (runsWorkflow ? !workflow : !prompt.trim()) || noDays || cronInvalid} onClick={() => void save()}>
          Save
        </button>
      </div>
    </div>
  )
}
