// The Editor's right column: the selected step's settings (per kind), where each of its ports
// leads, what happens when it fails, its problems; with no step selected, the workflow's inputs.
// Every change is a graph edit handed to `onChange` (typing into one field is one undo step).
import { useMemo } from 'react'
import type { NodeKind, OnError, Workflow, WorkflowNode, WorkflowProblem } from '../../../shared/model/workflows'
import type { LlmSelection } from '../../../shared/providers/types'
import { globalStart } from '../../../shared/agents/catalog.ts'
import { DEFAULT_WORKTREE_TAGS } from '../../../shared/types'
import { NODE_DEFS, canRouteErrors, isNodeKind } from '../../../shared/workflows/registry'
import { useAgentCatalog } from '../agents'
import { useAppStore } from '../store'
import type { Graph } from '../workflowGraph'
import { KIND_LINES, connect, disconnect, isTrigger, numberConfig, numberText, portTargets, removeElements, setConfig, setOnError, targetChoices } from '../workflowGraph'
import { saveNotice } from '../workflows'
import { scopeForStep, sessionSources } from '../workflowScope'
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
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  /** The Editor's notice: an inputs save that turned the workflow off */
  onNotice(text: string | null): void
  /** No step is selected any more (after Delete step) */
  onDeselect(): void
}

export function WorkflowInspector({ workflow, graph, nodeId, problems, disabled, onChange, onNotice, onDeselect }: Props): React.JSX.Element {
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
  return <StepInspector key={node.id} workflow={workflow} graph={graph} node={node} problems={problems} disabled={disabled} onChange={onChange} onDeselect={onDeselect} />
}

interface StepProps {
  workflow: Workflow
  graph: Graph
  node: WorkflowNode
  problems: readonly WorkflowProblem[]
  disabled: boolean
  onChange(next: Graph, coalesce?: string): void
  onDeselect(): void
}

function StepInspector({ workflow, graph, node, problems, disabled, onChange, onDeselect }: StepProps): React.JSX.Element {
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
      <KindFields node={node} draft={draft} scope={scope} disabled={disabled} set={set} />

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
      // Task 13 adds the Decide fields
      return null
  }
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
