// The Editor's right column: the selected step's settings (per kind), where each of its ports
// leads, what happens when it fails, its problems; with no step selected, the workflow's inputs.
// Every change is a graph edit handed to `onChange` (typing into one field is one undo step).
import { useId, useMemo, useState } from 'react'
import type { DecideMode, NodeKind, OnError, Workflow, WorkflowNode, WorkflowProblem } from '../../../shared/model/workflows'
import { DECIDE_LIMITS, REQUEST_LIMITS } from '../../../shared/model/workflows'
import type { LlmSelection } from '../../../shared/providers/types'
import { globalStart } from '../../../shared/agents/catalog.ts'
import { describeCron } from '../../../shared/cron.ts'
import { DEFAULT_AGENT_ID } from '../../../shared/plugins/agents'
import { DEFAULT_WORKTREE_TAGS } from '../../../shared/types'
import { NODE_DEFS, canRouteErrors, isNodeKind, requestOptions } from '../../../shared/workflows/registry'
import type { DecideAvailability } from '../../../shared/workflows/validate'
import { resolveDecideProvider } from '../../../shared/workflows/validate'
import { useAgentCatalog } from '../agents'
import { mergedWorktrees, useAppStore } from '../store'
import { useFeatures } from '../useFeatures'
import type { Graph } from '../workflowGraph'
import {
  KIND_LINES,
  addDecideOption,
  connect,
  cronDraft,
  cronDraftLeft,
  cronDraftSynced,
  cronDraftTyped,
  decideKeyProblem,
  decideOptions,
  disconnect,
  isTrigger,
  localTimeZone,
  minutesText,
  moveDecideOption,
  numberConfig,
  numberText,
  prEventsWith,
  portTargets,
  removeDecideOption,
  removeElements,
  renameDecideKey,
  replaceTrigger,
  replaceTriggerOptions,
  reservedKeys,
  setConfig,
  setDecideMode,
  setOnError,
  setRequestTimeout,
  targetChoices,
  thresholdConfig,
  thresholdText,
  triggerChoices
} from '../workflowGraph'
import {
  DECIDE_PROVIDER_OPTIONS,
  PR_EVENT_LABEL,
  TICKET_TRIGGER_NOTE,
  branchChoices,
  prEventChoices,
  prEventsOf,
  saveNotice,
  schedulePin,
  statusChecks,
  statusSelect,
  supportedTimeZones,
  ticketTriggerNames,
  ticketTriggerNamesWith,
  timeZoneChoices,
  type StatusCheck
} from '../workflows'
import type { ScopePath } from '../workflowScope'
import { LIVE_FIELD, scopeForStep, scopePaths, sessionSources } from '../workflowScope'
import { useTicketStatuses } from './useTicketStatuses'
import { AgentNote } from './AgentBits'
import { ConditionField } from './ConditionField'
import { ExpressionField } from './ExpressionField'
import { LlmPicker } from './LlmPicker'
import { WorkflowInputsEditor } from './WorkflowInputsEditor'
import { ProblemList } from './WorkflowProblemList'

interface Props {
  workflow: Workflow
  graph: Graph
  nodeId: string | null
  problems: readonly WorkflowProblem[]
  /** What can answer Decide steps now (useDecideStatus); null while unknown */
  decide: DecideAvailability | null
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  /** The Editor's notice: an inputs save that turned the workflow off */
  onNotice(text: string | null): void
  /** No step is selected any more (after Delete step) */
  onDeselect(): void
}

export function WorkflowInspector({ workflow, graph, nodeId, problems, decide, disabled, onChange, onNotice, onDeselect }: Props): React.JSX.Element {
  const node = nodeId === null ? undefined : graph.nodes.find((n) => n.id === nodeId)
  if (!node || !isNodeKind(node.kind)) {
    return (
      <aside className="wf-inspector" aria-label="Workflow inputs">
        <h3 className="wf-inspector-title">{workflow.name}</h3>
        <p className="muted">Select a step to edit it. Add steps from the left, by dragging one onto the canvas, or by double-clicking the canvas.</p>
        <h4 className="wf-inspector-heading">Inputs</h4>
        <WorkflowInputsEditor workflow={workflow} offline={disabled} onSaved={(r, from) => onNotice(saveNotice(from, {}, r.problems))} />
      </aside>
    )
  }
  // Keyed by step: every field's own state (the If builder's rows, an open completion list) belongs to one step
  return <StepInspector key={node.id} workflow={workflow} graph={graph} node={node} problems={problems} decide={decide} disabled={disabled} onChange={onChange} onDeselect={onDeselect} />
}

interface StepProps {
  workflow: Workflow
  graph: Graph
  node: WorkflowNode
  problems: readonly WorkflowProblem[]
  decide: DecideAvailability | null
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  onDeselect(): void
}

function StepInspector({ workflow, graph, node, problems, decide, disabled, onChange, onDeselect }: StepProps): React.JSX.Element {
  const def = NODE_DEFS[node.kind]
  const draft = useMemo(() => ({ inputs: workflow.inputs, nodes: graph.nodes, edges: graph.edges }), [workflow.inputs, graph])
  const scope = useMemo(() => scopeForStep(draft, node.id), [draft, node.id])
  /** A config change; `field` makes typing into it one undo step */
  const set = (patch: Record<string, unknown>, field?: string): void => onChange(setConfig(graph, node.id, patch), field === undefined ? undefined : `${node.id}.${field}`)
  const mine = problems.filter((p) => p.nodeId === node.id)
  const routable = canRouteErrors(node.kind)
  const oneWayOut = def.ports(node.config).length <= 1
  const targets = portTargets(graph, node.id)

  return (
    <aside className="wf-inspector" aria-label={`${def.label} ${node.id}`}>
      <div className="wf-inspector-head">
        <h3 className="wf-inspector-title">{def.label}</h3>
        <code className="wf-node-id">{node.id}</code>
        {!isTrigger(node) && (
          <button
            type="button"
            className="link-button wf-inspector-delete"
            disabled={disabled}
            onClick={() => {
              onChange(removeElements(graph, [node.id], []))
              onDeselect()
            }}
          >
            Delete step
          </button>
        )}
      </div>
      <p className="muted wf-inspector-line">
        {KIND_LINES[node.kind]}. Later steps read its results as <code>{`steps.${node.id}.…`}</code>
      </p>
      {isTrigger(node) && <ReplaceTrigger graph={graph} node={node} disabled={disabled} onChange={onChange} />}
      {node.kind === 'decide.ask' ? (
        <DecideFields node={node} graph={graph} scope={scope} decide={decide} disabled={disabled} onChange={onChange} set={set} />
      ) : node.kind === 'decide.request' ? (
        <RequestFields node={node} graph={graph} scope={scope} disabled={disabled} onChange={onChange} set={set} />
      ) : (
        <KindFields node={node} draft={draft} scope={scope} disabled={disabled} set={set} />
      )}

      {targets.length > 0 && (
        <section className="wf-inspector-section">
          <h4 className="wf-inspector-heading">Goes to</h4>
          {targets.map((t) => (
            <label key={t.port} className="wf-port-row">
              <span className={`wf-port-name port-${t.port}`}>{t.port}</span>
              <select
                aria-label={`${t.port} goes to`}
                value={t.to ?? ''}
                disabled={disabled}
                onChange={(e) => onChange(e.target.value ? (connect(graph, node.id, t.port, e.target.value) ?? graph) : disconnect(graph, node.id, t.port))}
              >
                <option value="">Nothing yet</option>
                {targetChoices(graph, node.id).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </section>
      )}

      {routable && (
        <fieldset className="wf-inspector-section wf-onerror" disabled={disabled}>
          <legend className="wf-inspector-heading">If it fails</legend>
          {(
            [
              ['fail', 'Fail the run'],
              ['continue', 'Go on to its next step'],
              ['route', 'Take its error way out']
            ] as const
          ).map(([value, text]) => (
            <label key={value} className="wf-check" title={value === 'continue' && !oneWayOut ? 'Only a step with one way out can go on' : undefined}>
              <input
                type="radio"
                name={`onerror-${node.id}`}
                checked={(node.onError ?? 'fail') === value}
                disabled={value === 'continue' && !oneWayOut && node.onError !== 'continue'}
                onChange={() => onChange(setOnError(graph, node.id, value as OnError))}
              />
              {text}
            </label>
          ))}
        </fieldset>
      )}

      <ProblemList problems={mine} />
    </aside>
  )
}

interface KindProps {
  node: WorkflowNode
  draft: { inputs: Workflow['inputs']; nodes: WorkflowNode[]; edges: Graph['edges'] }
  scope: ReturnType<typeof scopeForStep>
  disabled: boolean
  set(patch: Record<string, unknown>, field?: string): void
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The kind's own settings */
function KindFields({ node, draft, scope, disabled, set }: KindProps): React.JSX.Element | null {
  const c = node.config
  const repositories = useAppStore((s) => s.project?.repositories)
  const tags = useAppStore((s) => s.project?.worktreeTags) ?? DEFAULT_WORKTREE_TAGS
  const kind: NodeKind = node.kind
  switch (kind) {
    case 'trigger.manual':
      return (
        <label className="wf-check">
          <input type="checkbox" checked={c.allowNoWorktree === true} disabled={disabled} onChange={(e) => set({ allowNoWorktree: e.target.checked ? true : undefined })} />
          Allow runs without a worktree
        </label>
      )
    case 'logic.if':
      return <ConditionField value={text(c.condition)} scope={scope} disabled={disabled} onChange={(v) => set({ condition: v }, 'condition')} />
    case 'logic.end':
      return (
        <label className="wf-field">
          <span className="wf-field-label">The run ends as</span>
          <select value={c.outcome === 'failed' ? 'failed' : 'succeeded'} disabled={disabled} onChange={(e) => set({ outcome: e.target.value === 'failed' ? 'failed' : undefined })}>
            <option value="succeeded">Succeeded</option>
            <option value="failed">Failed</option>
          </select>
        </label>
      )
    case 'logic.wait':
      return <NumberField label="Minutes" value={c.minutes} disabled={disabled} onChange={(v) => set({ minutes: v }, 'minutes')} />
    case 'action.createWorktree':
      return (
        <>
          <label className="wf-field">
            <span className="wf-field-label">Repository</span>
            <select value={text(c.repositoryId)} disabled={disabled} onChange={(e) => set({ repositoryId: e.target.value })}>
              {!repositories?.some((r) => r.id === c.repositoryId) && (
                <option value={text(c.repositoryId)}>{text(c.repositoryId) === '' ? 'Choose a repository' : `${text(c.repositoryId)} (not in this project)`}</option>
              )}
              {(repositories ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <ExpressionField label="Branch" kind="template" value={text(c.branch)} scope={scope} disabled={disabled} onChange={(v) => set({ branch: v }, 'branch')} placeholder="fix/{{ ticket.id }}" />
        </>
      )
    case 'action.startAgent':
      return (
        <>
          <ExpressionField label="Prompt" kind="template" multiline value={text(c.prompt)} scope={scope} disabled={disabled} onChange={(v) => set({ prompt: v }, 'prompt')} />
          <ExpressionField label="Session title" kind="template" value={text(c.title)} scope={scope} disabled={disabled} onChange={(v) => set({ title: v === '' ? undefined : v }, 'title')} placeholder="Optional" />
          <AgentChoice llm={c.llm as LlmSelection | undefined} disabled={disabled} onChange={(llm) => set({ llm })} />
          <WaitFields config={c} disabled={disabled} set={set} />
        </>
      )
    case 'action.sendPrompt': {
      const sources = sessionSources(draft, node.id)
      return (
        <>
          <label className="wf-field">
            <span className="wf-field-label">Session</span>
            <select value={text(c.from)} disabled={disabled} onChange={(e) => set({ from: e.target.value })}>
              <option value="">{sources.length === 0 ? 'No Start agent step runs before it' : 'Choose a Start agent step'}</option>
              {text(c.from) !== '' && !sources.some((s) => s.id === c.from) && <option value={text(c.from)}>{text(c.from)} (not before it on every path)</option>}
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <ExpressionField label="Prompt" kind="template" multiline value={text(c.prompt)} scope={scope} disabled={disabled} onChange={(v) => set({ prompt: v }, 'prompt')} />
          <WaitFields config={c} disabled={disabled} set={set} />
        </>
      )
    }
    case 'action.shell':
      return (
        <>
          <ExpressionField
            label="Command"
            kind="shell"
            multiline
            value={text(c.command)}
            scope={scope}
            disabled={disabled}
            onChange={(v) => set({ command: v }, 'command')}
            hint="Runs with sh in the worktree. {{ }} values reach it as variables, never as shell text."
          />
          <NumberField label="Time limit (minutes, default 10)" value={c.timeoutMinutes} disabled={disabled} onChange={(v) => set({ timeoutMinutes: v }, 'timeoutMinutes')} />
        </>
      )
    case 'action.setTag':
      return (
        <label className="wf-field">
          <span className="wf-field-label">Tag</span>
          <select value={typeof c.tag === 'string' ? c.tag : ''} disabled={disabled} onChange={(e) => set({ tag: e.target.value === '' ? null : e.target.value })}>
            <option value="">No tag (clears it)</option>
            {typeof c.tag === 'string' && !tags.some((t) => t.id === c.tag) && <option value={c.tag}>{c.tag}</option>}
            {tags.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      )
    case 'action.setNote':
      return (
        <>
          <label className="wf-field">
            <span className="wf-field-label">The note</span>
            <select value={c.mode === 'append' ? 'append' : 'replace'} disabled={disabled} onChange={(e) => set({ mode: e.target.value })}>
              <option value="replace">Is replaced by</option>
              <option value="append">Gets at its end</option>
            </select>
          </label>
          <ExpressionField label="Note" kind="template" multiline value={text(c.note)} scope={scope} disabled={disabled} onChange={(v) => set({ note: v }, 'note')} />
        </>
      )
    case 'action.setTicket':
      return <ExpressionField label="Ticket" kind="template" value={text(c.ticket)} scope={scope} disabled={disabled} onChange={(v) => set({ ticket: v }, 'ticket')} placeholder="ENG-123 or a link" />
    case 'action.linkPr':
      return (
        <>
          <ExpressionField label="Pull request" kind="template" value={text(c.url)} scope={scope} disabled={disabled} onChange={(v) => set({ url: v }, 'url')} placeholder="A pull request link" />
          <label className="wf-check">
            <input type="checkbox" checked={c.watch === true} disabled={disabled} onChange={(e) => set({ watch: e.target.checked })} />
            Watch it (checks, reviews, merge)
          </label>
        </>
      )
    case 'decide.ask':
      return null // StepInspector draws DecideFields, which needs the graph
    case 'trigger.schedule':
      return <ScheduleFields node={node} disabled={disabled} set={set} />
    case 'trigger.pr':
      return <PrTriggerFields node={node} disabled={disabled} set={set} />
    case 'trigger.task':
      return <TaskTriggerFields />
    case 'trigger.ticket':
      return <TicketTriggerFields node={node} disabled={disabled} set={set} />
    case 'action.setTicketStatus':
      return <TicketStatusFields node={node} disabled={disabled} set={set} />
    case 'action.commentOnPr':
      return (
        <ExpressionField
          label="Comment"
          kind="template"
          multiline
          value={text(c.body)}
          scope={scope}
          disabled={disabled}
          onChange={(v) => set({ body: v }, 'body')}
          hint="Posted on the worktree's linked pull request, as the account the server is signed in with. At most 10 000 characters, as written and once filled in."
        />
      )
    case 'decide.request':
      return null // StepInspector draws RequestFields, which needs the graph
    case 'action.quickButton':
    case 'action.customTags':
    case 'action.speak':
      return null // W6a: their forms come with the editor's task
  }
}

// ---- Writes (W3b) ---------------------------------------------------------------------------------------

/**
 * A Set ticket status step: a status name from the project's ticket provider (workflow.ticketStatuses). A stored name the
 * list lacks stays selected, marked; without a list (asking, unsupported, failed) the select keeps the stored name and says
 * why. A problem with the provider shows only when the step runs: the workflow still saves.
 */
function TicketStatusFields({ node, disabled, set }: { node: WorkflowNode; disabled: boolean; set(patch: Record<string, unknown>, field?: string): void }): React.JSX.Element {
  const view = useTicketStatuses()
  const stored = text(node.config.status)
  // The answer's provider is already the plugin's name: "(not found in <provider>)"
  const { options, hint } = statusSelect(view, stored)
  return (
    <label className="wf-field wf-ticket-status">
      <span className="wf-field-label">Status</span>
      <select aria-label="Status" value={stored} disabled={disabled} onChange={(e) => set({ status: e.target.value })}>
        {options.map((o) => (
          <option key={o.value} value={o.value} data-teams={o.teams} title={o.teams ? `Teams: ${o.teams.split(' ').join(', ')}` : undefined}>
            {o.label}
          </option>
        ))}
      </select>
      <span className="wf-field-hint muted wf-ticket-status-hint">{hint}</span>
    </label>
  )
}

// ---- Event triggers (W3a) -----------------------------------------------------------------------------

/** A Schedule trigger: its cron line and what it means, its time zone, and the worktree its runs are on (none, or one pinned) */
function ScheduleFields({ node, disabled, set }: { node: WorkflowNode; disabled: boolean; set(patch: Record<string, unknown>, field?: string): void }): React.JSX.Element {
  const c = node.config
  const cron = text(c.cron)
  const timeZone = text(c.timeZone)
  const pin = schedulePin(c)
  const project = useAppStore((s) => s.project)
  const hostWorktrees = useAppStore((s) => s.hostWorktrees)
  const worktrees = useMemo(() => (project ? mergedWorktrees(project, hostWorktrees) : []), [project, hostWorktrees])
  const repositories = project?.repositories ?? []
  const local = useMemo(() => localTimeZone(), [])
  // The cron line's own text while typed: a half-typed line would be autosaved, and the server stores an invalid workflow off
  const [cronState, setCronState] = useState(() => cronDraft(cron))
  const draft = cronDraftSynced(cronState, cron)
  if (draft !== cronState) setCronState(draft)
  const leaveCron = (): void => {
    const r = cronDraftLeft(draft)
    setCronState(r.draft)
    if (r.apply) set({ cron: r.draft.typed }, 'cron')
  }
  const zones = useMemo(() => timeZoneChoices(timeZone, local, supportedTimeZones()), [timeZone, local])
  const cronId = useId()
  const branchesId = useId()
  return (
    <div className="wf-trigger-schedule">
      <label className="wf-field">
        <span className="wf-field-label">Schedule (cron: minute hour day month weekday)</span>
        <input
          type="text"
          aria-label="Schedule"
          aria-describedby={cronId}
          className="wf-mono"
          value={draft.typed}
          spellCheck={false}
          disabled={disabled}
          placeholder="0 9 * * 1-5"
          onChange={(e) => {
            const r = cronDraftTyped(draft, e.target.value, timeZone)
            setCronState(r.draft)
            if (r.apply) set({ cron: e.target.value }, 'cron')
          }}
          onBlur={leaveCron}
          onKeyDown={(e) => {
            if (e.key === 'Enter') leaveCron()
          }}
        />
        <span id={cronId} className="wf-field-hint wf-cron-text">
          {describeCron(draft.typed)}
        </span>
      </label>
      <label className="wf-field">
        <span className="wf-field-label">Time zone</span>
        <select aria-label="Time zone" value={timeZone} disabled={disabled} onChange={(e) => set({ timeZone: e.target.value })}>
          {timeZone === '' && <option value="">Pick a time zone</option>}
          {zones.map((z) => (
            <option key={z} value={z}>
              {z === local ? `${z} (this computer)` : z}
            </option>
          ))}
        </select>
      </label>
      <label className="wf-field">
        <span className="wf-field-label">Worktree</span>
        <select
          className="wf-pin-repo"
          value={pin?.repoId ?? ''}
          disabled={disabled}
          onChange={(e) => {
            const repoId = e.target.value
            if (repoId === '') return set({ worktree: undefined })
            // Never an empty branch (instantly invalid, so the autosave would turn the workflow off): the branch typed
            // so far, else the repository's primary worktree's, else its first, else main
            const primary = worktrees.find((w) => w.repoId === repoId && w.isMain && !w.prunable)?.branch
            set({ worktree: { repoId, branch: pin?.branch.trim() ? pin.branch : (primary ?? branchChoices(worktrees, repoId)[0] ?? 'main') } })
          }}
        >
          <option value="">None: runs without a worktree</option>
          {pin && !repositories.some((r) => r.id === pin.repoId) && <option value={pin.repoId}>{pin.repoId} (not in this project)</option>}
          {repositories.map((r) => (
            <option key={r.id} value={r.id}>
              A worktree of {r.name}
            </option>
          ))}
        </select>
      </label>
      {pin && (
        <label className="wf-field">
          <span className="wf-field-label">Branch</span>
          <input
            type="text"
            aria-label="Pinned branch"
            className="wf-mono"
            list={branchesId}
            value={pin.branch}
            spellCheck={false}
            disabled={disabled}
            placeholder="main"
            onChange={(e) => set({ worktree: { repoId: pin.repoId, branch: e.target.value } }, 'worktree.branch')}
          />
          <datalist id={branchesId}>
            {branchChoices(worktrees, pin.repoId).map((b) => (
              <option key={b} value={b} />
            ))}
          </datalist>
        </label>
      )}
      <span className="wf-field-hint muted">
        {pin
          ? "Each run is on this branch's worktree; a run is refused while it isn't checked out."
          : 'Runs have no worktree: a step that needs one must come after a Create worktree step.'}
      </span>
    </div>
  )
}

/**
 * A PR event trigger: which of a linked pull request's changes start a run. The review events need workflowWrites, Opened needs
 * workflowData (W5); without it one already stored still shows (so it can be unticked), marked as needing a newer server.
 */
function PrTriggerFields({ node, disabled, set }: { node: WorkflowNode; disabled: boolean; set(patch: Record<string, unknown>, field?: string): void }): React.JSX.Element {
  const features = useFeatures()
  const events = prEventsOf(node.config)
  return (
    <fieldset className="wf-inspector-section wf-trigger-pr" disabled={disabled}>
      <legend className="wf-inspector-heading">Starts when a pull request</legend>
      {prEventChoices(node.config, features.workflowWrites, features.workflowData).map(({ event: e, needsNewer }) => (
        <label key={e} className="wf-check">
          <input type="checkbox" data-event={e} checked={events.includes(e)} onChange={(ev) => set({ events: prEventsWith(node.config.events, e, ev.target.checked) })} />
          {PR_EVENT_LABEL[e].charAt(0).toUpperCase() + PR_EVENT_LABEL[e].slice(1)}
          {needsNewer && <span className="muted wf-needs-newer"> (needs a newer server)</span>}
        </label>
      ))}
      <span className="wf-field-hint muted">
        Any worktree&apos;s linked pull request, watched or not; the run is on that worktree. The first look at a pull request (and the first after the server restarts)
        only notes how it stands. Opened is the exception: a pull request newly linked to a worktree starts it once, the first time it is seen open.
      </span>
    </fieldset>
  )
}

/**
 * A ticket trigger: the statuses a linked ticket's change goes to (at least one; its check says so) and, unless any status
 * will do, comes from, ticked from the project's ticket provider's list (workflow.ticketStatuses). A ticked name the list
 * lacks stays, marked; without a list the ticked names show as they are, with why. Unticking "Any status" shows the list
 * without changing anything (no From name yet is still any status); ticking it clears the From names.
 */
function TicketTriggerFields({ node, disabled, set }: { node: WorkflowNode; disabled: boolean; set(patch: Record<string, unknown>, field?: string): void }): React.JSX.Element {
  const view = useTicketStatuses()
  const to = ticketTriggerNames(node.config, 'to')
  const from = ticketTriggerNames(node.config, 'from')
  const [pickFrom, setPickFrom] = useState(false)
  const showFrom = pickFrom || from.length > 0
  const toChecks = statusChecks(view, to)
  const fromChecks = statusChecks(view, from)
  return (
    <div className="wf-trigger-ticket">
      <fieldset className="wf-inspector-section wf-trigger-ticket-to" disabled={disabled}>
        <legend className="wf-inspector-heading">Changes to</legend>
        {toChecks.checks.map((s) => (
          <StatusCheckbox key={s.name} check={s} onChange={(on) => set({ to: ticketTriggerNamesWith(node.config, 'to', s.name, on) })} />
        ))}
        {toChecks.hint && <span className="wf-field-hint muted wf-ticket-statuses-hint">{toChecks.hint}</span>}
      </fieldset>
      <fieldset className="wf-inspector-section wf-trigger-ticket-from" disabled={disabled}>
        <legend className="wf-inspector-heading">Changes from</legend>
        <label className="wf-check">
          <input
            type="checkbox"
            className="wf-ticket-any"
            checked={!showFrom}
            onChange={(e) => {
              setPickFrom(!e.target.checked)
              if (e.target.checked && from.length > 0) set({ from: [] })
            }}
          />
          Any status
        </label>
        {showFrom &&
          fromChecks.checks.map((s) => (
            <StatusCheckbox
              key={s.name}
              check={s}
              onChange={(on) => {
                // Unticking the last From name keeps the list open ("None ticked yet"), as opening it with the toggle does
                setPickFrom(true)
                set({ from: ticketTriggerNamesWith(node.config, 'from', s.name, on) })
              }}
            />
          ))}
        {showFrom && from.length === 0 && <span className="wf-field-hint muted">None ticked yet: it starts from any status.</span>}
        {showFrom && fromChecks.hint && <span className="wf-field-hint muted wf-ticket-statuses-hint">{fromChecks.hint}</span>}
      </fieldset>
      <span className="wf-field-hint muted wf-trigger-ticket-note">{TICKET_TRIGGER_NOTE}</span>
    </div>
  )
}

/** One status of a ticket trigger: its name ticked or not; `data-status` / `data-teams` for the smoke and the title */
function StatusCheckbox({ check, onChange }: { check: StatusCheck; onChange(on: boolean): void }): React.JSX.Element {
  return (
    <label className="wf-check" title={check.teams ? `Teams: ${check.teams.split(' ').join(', ')}` : undefined}>
      <input type="checkbox" data-status={check.name} data-teams={check.teams} checked={check.checked} onChange={(e) => onChange(e.target.checked)} />
      {check.label}
    </label>
  )
}

/** A Task started trigger: nothing to set */
function TaskTriggerFields(): React.JSX.Element {
  return (
    <p className="muted wf-trigger-task">
      Runs when you start a task with Start with workflow… on the Tasks page: on the task&apos;s new worktree, instead of an agent session. Later steps read the task as{' '}
      <code>task.title</code>, <code>task.description</code>, <code>task.id</code> and <code>task.branch</code>.
    </p>
  )
}

/**
 * The trigger's Replace trigger: another kind this server runs, in the same place, its connection kept. One
 * onChange with no coalesce key, so the swap is one undo step. Without workflowTriggers an event trigger
 * shows as itself ("needs a newer server") and only Run by hand is offered; without workflowTicketTrigger the
 * same goes for a ticket trigger.
 */
function ReplaceTrigger({ graph, node, disabled, onChange }: { graph: Graph; node: WorkflowNode; disabled: boolean; onChange(next: Graph, coalesce?: string): void }): React.JSX.Element | null {
  const features = useFeatures()
  const select = replaceTriggerOptions(node.kind, triggerChoices(features.workflowTriggers, features.workflowTicketTrigger))
  if (!select) return null
  return (
    <label className="wf-field wf-replace-trigger">
      <span className="wf-field-label">Replace trigger</span>
      <select
        aria-label="Replace trigger"
        value={select.value}
        disabled={disabled}
        onChange={(e) => {
          // A trigger's defaults read no repository or tag; a schedule takes this computer's time zone
          const swapped = replaceTrigger(graph, e.target.value as NodeKind, { repositoryIds: [], tagIds: [] })
          if (swapped) onChange(swapped.graph)
        }}
      >
        {select.options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
      <span className="wf-field-hint muted">Its connection stays; its settings start over.</span>
    </label>
  )
}

function NumberField({ label, value, disabled, onChange }: { label: string; value: unknown; disabled: boolean; onChange(v: number | string | undefined): void }): React.JSX.Element {
  return (
    <label className="wf-field">
      <span className="wf-field-label">{label}</span>
      <input type="text" inputMode="numeric" value={numberText(value)} disabled={disabled} onChange={(e) => onChange(numberConfig(e.target.value))} />
    </label>
  )
}

function WaitFields({ config, disabled, set }: { config: Record<string, unknown>; disabled: boolean; set(patch: Record<string, unknown>, field?: string): void }): React.JSX.Element {
  return (
    <>
      <label className="wf-check">
        <input type="checkbox" checked={config.wait === true} disabled={disabled} onChange={(e) => set({ wait: e.target.checked })} />
        Wait for the agent to finish
      </label>
      {(config.wait === true || config.timeoutMinutes !== undefined) && (
        <NumberField label="Time limit (minutes, default 60)" value={config.timeoutMinutes} disabled={disabled} onChange={(v) => set({ timeoutMinutes: v }, 'timeoutMinutes')} />
      )}
    </>
  )
}

/** The agent a Start agent step runs: the project's default, or one picked (as the Automations editor does) */
function AgentChoice({ llm, disabled, onChange }: { llm: LlmSelection | undefined; disabled: boolean; onChange(llm: LlmSelection | undefined): void }): React.JSX.Element {
  const catalog = useAgentCatalog()
  const serverDefault = useAppStore((s) => s.serverAgents?.llmDefault)
  return (
    <fieldset className="wf-field wf-agent-choice" disabled={disabled}>
      <label className="wf-check">
        <input type="checkbox" checked={!llm} onChange={(e) => onChange(e.target.checked ? undefined : globalStart(serverDefault, catalog))} />
        The project&apos;s default agent
      </label>
      <span className="wf-field-hint muted">
        Runs without a worktree start a Global session: with this box checked they use the Global agent; an agent picked here runs there without Trek&apos;s tools unless it has them.
      </span>
      {llm && <LlmPicker value={llm} onChange={onChange} catalog={catalog} />}
      <AgentNote llm={llm} />
    </fieldset>
  )
}

// ---- Decide (W2a) -------------------------------------------------------------------------------------

interface DecideProps {
  node: WorkflowNode
  graph: Graph
  scope: ReturnType<typeof scopeForStep>
  decide: DecideAvailability | null
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  set(patch: Record<string, unknown>, field?: string): void
}

const DECIDE_MODES: readonly { value: DecideMode; label: string }[] = [
  { value: 'choice', label: 'One of several options' },
  { value: 'yesno', label: 'Yes or no' },
  { value: 'score', label: 'A score on a scale' }
]

/** A Decide step: its question, its options (or levels, or yes/no meanings), what it sends, its threshold and who answers */
function DecideFields({ node, graph, scope, decide, disabled, onChange, set }: DecideProps): React.JSX.Element {
  const c = node.config
  const mode: DecideMode = c.mode === 'yesno' || c.mode === 'score' ? c.mode : 'choice'
  const options = decideOptions(c)
  const keys = options.map((o) => o.key)
  const noun = mode === 'score' ? 'Level' : 'Option'
  const [min, max] = mode === 'yesno' ? [0, 0] : DECIDE_LIMITS[mode]
  return (
    <>
      <label className="wf-field">
        <span className="wf-field-label">Kind of answer</span>
        <select value={mode} disabled={disabled} onChange={(e) => onChange(setDecideMode(graph, node.id, e.target.value as DecideMode))}>
          {DECIDE_MODES.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <ExpressionField
        label="Question"
        kind="template"
        multiline
        value={text(c.question)}
        scope={scope}
        disabled={disabled}
        onChange={(v) => set({ question: v }, 'question')}
        placeholder="What kind of change is this?"
      />

      {mode === 'yesno' ? (
        <>
          <label className="wf-field">
            <span className="wf-field-label">Yes means</span>
            <input type="text" value={text(c.yesMeans)} disabled={disabled} placeholder="Optional" onChange={(e) => set({ yesMeans: e.target.value === '' ? undefined : e.target.value }, 'yesMeans')} />
          </label>
          <label className="wf-field">
            <span className="wf-field-label">No means</span>
            <input type="text" value={text(c.noMeans)} disabled={disabled} placeholder="Optional" onChange={(e) => set({ noMeans: e.target.value === '' ? undefined : e.target.value }, 'noMeans')} />
          </label>
        </>
      ) : (
        <section className="wf-inspector-section wf-decide-options">
          <h4 className="wf-inspector-heading">{mode === 'score' ? 'Levels, lowest first' : 'Options'}</h4>
          <span className="wf-field-hint muted">
            Each key is a way out of the step; later steps read the one picked as <code>{`steps.${node.id}.answer`}</code>.
          </span>
          {options.map((o, i) => (
            // keyed by row, not by key: a rename doesn't remount the row, so focus stays where it was
            <div key={i} className="wf-decide-option">
              <OptionKeyField
                label={`${noun} ${i + 1} key`}
                value={o.key}
                keys={keys}
                index={i}
                reserved={reservedKeys(node.kind)}
                disabled={disabled}
                onRename={(next) => {
                  const g = renameDecideKey(graph, node.id, o.key, next, i)
                  if (g) onChange(g)
                }}
              />
              <input
                type="text"
                aria-label={`${noun} ${i + 1} description`}
                className="wf-decide-option-description"
                value={o.description}
                disabled={disabled}
                placeholder="What it means"
                onChange={(e) => set({ options: options.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)) }, `options.${i}.description`)}
              />
              <span className="wf-decide-option-buttons">
                <button
                  type="button"
                  className="link-button"
                  aria-label={`Move ${noun.toLowerCase()} ${i + 1} up`}
                  title="Move up"
                  disabled={disabled || i === 0}
                  onClick={() => onChange(moveDecideOption(graph, node.id, i, -1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="link-button"
                  aria-label={`Move ${noun.toLowerCase()} ${i + 1} down`}
                  title="Move down"
                  disabled={disabled || i === options.length - 1}
                  onClick={() => onChange(moveDecideOption(graph, node.id, i, 1))}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="link-button"
                  aria-label={`Delete ${noun.toLowerCase()} ${i + 1}`}
                  title={options.length <= min ? `It needs at least ${min}` : 'Delete, with its connection'}
                  disabled={disabled || options.length <= min}
                  onClick={() => onChange(removeDecideOption(graph, node.id, o.key, i))}
                >
                  ✕
                </button>
              </span>
            </div>
          ))}
          <button
            type="button"
            className="link-button wf-decide-add"
            title={options.length >= max ? `At most ${max}` : undefined}
            disabled={disabled || options.length >= max}
            onClick={() => onChange(addDecideOption(graph, node.id))}
          >
            + Add {noun.toLowerCase()}
          </button>
        </section>
      )}

      <DecideState node={node} scope={scope} disabled={disabled} set={set} />
      <ExpressionField
        label="Context"
        kind="template"
        multiline
        value={text(c.context)}
        scope={scope}
        disabled={disabled}
        onChange={(v) => set({ context: v === '' ? undefined : v }, 'context')}
        placeholder="Optional: more for it to go on"
      />
      <ThresholdField value={c.threshold} disabled={disabled} onChange={(v) => set({ threshold: v }, 'threshold')} />
      <DecideProvider node={node} decide={decide} disabled={disabled} set={set} />
    </>
  )
}

// ---- Request decision (W2b) ---------------------------------------------------------------------------

/** A Request decision step: the question you are asked, the buttons you answer with, and an optional time limit */
function RequestFields({
  node,
  graph,
  scope,
  disabled,
  onChange,
  set
}: {
  node: WorkflowNode
  graph: Graph
  scope: ReturnType<typeof scopeForStep>
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  set(patch: Record<string, unknown>, field?: string): void
}): React.JSX.Element {
  const c = node.config
  const options = requestOptions(c)
  const keys = options.map((o) => o.key)
  const reserved = reservedKeys(node.kind)
  const [min, max] = REQUEST_LIMITS
  return (
    <>
      <ExpressionField
        label="Question"
        kind="template"
        multiline
        value={text(c.question)}
        scope={scope}
        disabled={disabled}
        onChange={(v) => set({ question: v }, 'question')}
        placeholder="Ship this to production?"
      />
      <section className="wf-inspector-section wf-decide-options">
        <h4 className="wf-inspector-heading">Answers</h4>
        <span className="wf-field-hint muted">
          Each is a button on the waiting run and a way out of the step; later steps read the one picked as <code>{`steps.${node.id}.answer`}</code>.
        </span>
        {options.map((o, i) => (
          // keyed by row, not by key: a rename doesn't remount the row, so focus stays where it was
          <div key={i} className="wf-decide-option">
            <OptionKeyField
              label={`Answer ${i + 1} key`}
              value={o.key}
              keys={keys}
              index={i}
              reserved={reserved}
              disabled={disabled}
              onRename={(next) => {
                const g = renameDecideKey(graph, node.id, o.key, next, i)
                if (g) onChange(g)
              }}
            />
            <input
              type="text"
              aria-label={`Answer ${i + 1} button`}
              className="wf-decide-option-description"
              value={o.label}
              disabled={disabled}
              placeholder="The button's text"
              onChange={(e) => set({ options: options.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) }, `options.${i}.label`)}
            />
            <span className="wf-decide-option-buttons">
              <button
                type="button"
                className="link-button"
                aria-label={`Move answer ${i + 1} up`}
                title="Move up"
                disabled={disabled || i === 0}
                onClick={() => onChange(moveDecideOption(graph, node.id, i, -1))}
              >
                ↑
              </button>
              <button
                type="button"
                className="link-button"
                aria-label={`Move answer ${i + 1} down`}
                title="Move down"
                disabled={disabled || i === options.length - 1}
                onClick={() => onChange(moveDecideOption(graph, node.id, i, 1))}
              >
                ↓
              </button>
              <button
                type="button"
                className="link-button"
                aria-label={`Delete answer ${i + 1}`}
                title={options.length <= min ? `It needs at least ${min}` : 'Delete, with its connection'}
                disabled={disabled || options.length <= min}
                onClick={() => onChange(removeDecideOption(graph, node.id, o.key, i))}
              >
                ✕
              </button>
            </span>
          </div>
        ))}
        <button
          type="button"
          className="link-button wf-decide-add"
          title={options.length >= max ? `At most ${max}` : undefined}
          disabled={disabled || options.length >= max}
          onClick={() => onChange(addDecideOption(graph, node.id))}
        >
          + Add answer
        </button>
      </section>
      <TimeLimitField value={c.timeoutMinutes} disabled={disabled} onChange={(v) => onChange(setRequestTimeout(graph, node.id, v), `${node.id}.timeoutMinutes`)} />
    </>
  )
}

/**
 * A Request decision's time limit: its own text while typing ('07' stores 7 and must still show '07'), the stored
 * value once it changes elsewhere. Emptying it takes effect on leaving the field, so retyping a limit keeps the
 * timeout way out and its connection (a blank field would drop both on every keystroke).
 */
function TimeLimitField({ value, disabled, onChange }: { value: unknown; disabled: boolean; onChange(v: number | string | undefined): void }): React.JSX.Element {
  const [typed, setTyped] = useState(() => numberText(value))
  const [focused, setFocused] = useState(false)
  const hintId = useId()
  return (
    <label className="wf-field">
      <span className="wf-field-label">Time limit (minutes, optional)</span>
      <input
        type="text"
        inputMode="numeric"
        value={focused && typed.trim() === '' ? typed : minutesText(typed, value)}
        disabled={disabled}
        placeholder="None: it waits until answered"
        aria-describedby={hintId}
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          setTyped(e.target.value)
          if (e.target.value.trim() !== '') onChange(numberConfig(e.target.value))
        }}
        onBlur={(e) => {
          setFocused(false)
          if (e.target.value.trim() === '' && value !== undefined) onChange(undefined)
        }}
      />
      <span id={hintId} className="wf-field-hint muted">
        With one, nobody answering in time takes its timeout way out. Emptying the field removes it when you leave the field.
      </span>
    </label>
  )
}

/** The confidence threshold: its own text while typing ("0." stores 0 and must still show "0."), the stored value once it changes elsewhere */
function ThresholdField({ value, disabled, onChange }: { value: unknown; disabled: boolean; onChange(v: number | string): void }): React.JSX.Element {
  const [typed, setTyped] = useState(() => numberText(value))
  const hintId = useId()
  return (
    <label className="wf-field">
      <span className="wf-field-label">Confidence threshold (0–1)</span>
      <input
        type="text"
        inputMode="decimal"
        value={thresholdText(typed, value)}
        disabled={disabled}
        aria-describedby={hintId}
        onChange={(e) => {
          setTyped(e.target.value)
          onChange(thresholdConfig(e.target.value))
        }}
      />
      <span id={hintId} className="wf-field-hint muted">
        Under it the run takes low_confidence; with that not connected, the top answer.
      </span>
    </label>
  )
}

/** An option's key, edited as text and renamed (its connection moving with it) on Enter or leaving the field, once it is a usable key; Escape puts it back */
function OptionKeyField({
  label,
  value,
  keys,
  index,
  reserved,
  disabled,
  onRename
}: {
  label: string
  value: string
  keys: readonly string[]
  index: number
  /** The step kind's own ways out (reservedKeys) */
  reserved?: readonly string[]
  disabled: boolean
  onRename(key: string): void
}): React.JSX.Element {
  const [draft, setDraft] = useState(value)
  // The stored key changed (this rename, a move, an undo, another window): the draft starts again from it, without a remount
  const [seen, setSeen] = useState(value)
  if (seen !== value) {
    setSeen(value)
    setDraft(value)
  }
  const problem = draft === value ? null : decideKeyProblem(keys, index, draft, reserved)
  const errorId = useId()
  const commit = (): void => {
    if (draft !== value && problem === null) onRename(draft)
  }
  return (
    <span className="wf-decide-option-key">
      <input
        type="text"
        aria-label={label}
        className="wf-mono"
        value={draft}
        disabled={disabled}
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? errorId : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            setDraft(value)
          }
        }}
      />
      {problem && (
        <span id={errorId} className="error-text wf-field-hint">
          {problem}
        </span>
      )}
    </span>
  )
}

/** The properties it sends with the question, as checkboxes grouped by where they come from; a checked path no longer in scope is listed so it can be unchecked */
function DecideState({
  node,
  scope,
  disabled,
  set
}: {
  node: WorkflowNode
  scope: ReturnType<typeof scopeForStep>
  disabled: boolean
  set(patch: Record<string, unknown>, field?: string): void
}): React.JSX.Element {
  const paths = useMemo(() => scopePaths(scope), [scope])
  const state = Array.isArray(node.config.state) ? node.config.state.filter((p): p is string => typeof p === 'string') : []
  const checked = new Set(state)
  const known = new Set(paths.map((p) => p.path))
  const stale = state.filter((p) => !known.has(p))
  const toggle = (path: string, on: boolean): void => {
    const next = new Set(checked)
    if (on) next.add(path)
    else next.delete(path)
    // scope order first, then what is no longer in scope, so the stored list doesn't churn
    set({ state: [...paths.map((p) => p.path).filter((p) => next.has(p)), ...stale.filter((p) => next.has(p))] })
  }
  const groups: { title: string; items: ScopePath[] }[] = [
    { title: 'Inputs', items: paths.filter((p) => p.path.startsWith('inputs.')) },
    { title: 'Worktree, ticket, pull request and trigger', items: paths.filter((p) => !p.path.startsWith('inputs.') && !p.path.startsWith('steps.')) },
    { title: 'Earlier steps', items: paths.filter((p) => p.path.startsWith('steps.')) }
  ].filter((g) => g.items.length > 0)
  return (
    <fieldset className="wf-inspector-section wf-decide-state" disabled={disabled}>
      <legend className="wf-inspector-heading">Sends with the question</legend>
      {groups.map((g) => (
        <div key={g.title} className="wf-decide-state-group" role="group" aria-label={g.title}>
          <span className="wf-field-label">{g.title}</span>
          {g.items.map((p) => (
            <label key={p.path} className="wf-check">
              <input type="checkbox" checked={checked.has(p.path)} onChange={(e) => toggle(p.path, e.target.checked)} />
              <code>{p.path}</code>{' '}
              <span className="muted">
                {p.label}
                {p.live && <span className="wf-live">{LIVE_FIELD}</span>}
              </span>
            </label>
          ))}
        </div>
      ))}
      {stale.map((p) => (
        <label key={p} className="wf-check">
          <input type="checkbox" checked onChange={() => toggle(p, false)} />
          <code>{p}</code> <span className="error-text">not available here</span>
        </label>
      ))}
    </fieldset>
  )
}

/** Who answers: Auto, Jev or an agent; what Auto picks now; and which agent */
function DecideProvider({
  node,
  decide,
  disabled,
  set
}: {
  node: WorkflowNode
  decide: DecideAvailability | null
  disabled: boolean
  set(patch: Record<string, unknown>, field?: string): void
}): React.JSX.Element {
  const c = node.config
  const catalog = useAgentCatalog()
  const provider = c.provider === 'jev' || c.provider === 'agent' ? c.provider : 'auto'
  const agent = typeof c.agent === 'string' && c.agent.trim() !== '' ? c.agent : undefined
  const auto = decide ? resolveDecideProvider({ ...c, provider: 'auto' }, decide) : null
  // agent is never null under Auto (resolveDecideProvider)
  // Jev is out when there is no key or the TypeSafe plugin is off: the status doesn't say which
  const autoLine = !auto
    ? 'Auto uses: checking…'
    : auto.provider === 'jev'
      ? 'Auto uses: Jev'
      : `Auto uses: ${catalog.label(auto.agent ?? undefined)} (Jev unavailable)`
  // The step's empty choice: the project's default agent when it can answer, else the built-in one (as resolveDecideProvider)
  const defaultChoice = !decide
    ? "The project's default"
    : decide.defaultAgent !== null
      ? `The project's default (${catalog.label(decide.defaultAgent)})`
      : `The built-in agent (${catalog.label(DEFAULT_AGENT_ID)})`
  const able = decide?.agents ?? []
  return (
    <fieldset className="wf-inspector-section" disabled={disabled}>
      <legend className="wf-inspector-heading">Who decides</legend>
      <div role="radiogroup" aria-label="Who decides" className="wf-decide-provider">
        {DECIDE_PROVIDER_OPTIONS.map((o) => (
          <label key={o.value} className="wf-check" title={o.line}>
            <input type="radio" name={`provider-${node.id}`} checked={provider === o.value} onChange={() => set({ provider: o.value })} />
            {o.label}
          </label>
        ))}
      </div>
      {provider === 'auto' && (
        <span className="wf-field-hint muted wf-decide-auto" role="status">
          {autoLine}
        </span>
      )}
      {provider !== 'jev' && (
        <label className="wf-field">
          <span className="wf-field-label">{provider === 'auto' ? 'Agent, if Jev can’t answer' : 'Agent'}</span>
          <select value={agent ?? ''} onChange={(e) => set({ agent: e.target.value === '' ? undefined : e.target.value })}>
            <option value="">{defaultChoice}</option>
            {able.map((id) => (
              <option key={id} value={id}>
                {catalog.label(id)}
              </option>
            ))}
            {agent !== undefined && !able.includes(agent) && (
              <option value={agent}>{`${catalog.label(agent)}${decide ? ' (can’t answer decisions)' : ''}`}</option>
            )}
          </select>
        </label>
      )}
    </fieldset>
  )
}
