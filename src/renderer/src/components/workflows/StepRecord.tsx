// src/renderer/src/components/workflows/StepRecord.tsx
// One step's record in the run's detail: a head that folds it, and under it what the step read,
// decided, found, was answered, took in and gave out.
import { useEffect, useRef, useState } from 'react'
import type { WorkflowRun } from '../../../../shared/model/workflows'
import { findingLocation, type FindingGroup } from '../../../../shared/workflows/findings.ts'
import { agentsLabel, readsText } from '../../../../shared/workflows/runs.ts'
import { useAgentCatalog } from '../../agents'
import { useAppStore } from '../../store'
import { revealTerminal } from '../../terminals'
import {
  STEP_STATUS_WORDS,
  answeredByText,
  childRunOf,
  decisionBars,
  decisionConfidenceLine,
  decisionProviderLine,
  decisionUsageText,
  requestAnswerLabel,
  stepRecordOpen,
  type StepField,
  type StepRow
} from '../../workflowRuns'
import { at, when } from './runHooks'
import { StepAskPanel, StepMenu, useStepHandling } from './StepActions'
import { WorkflowMark } from './WorkflowMark'

/** W7b: what a step's agents reported, by severity: each finding's title, agent and place; its detail folded */
function FindingsList({ groups }: { groups: FindingGroup[] }): React.JSX.Element {
  return (
    <div className="workflow-findings">
      {groups.map((g) => (
        <div key={g.severity} className={`workflow-findings-group ${g.severity}`}>
          <span className="workflow-findings-title">
            {g.label} ({g.items.length})
          </span>
          <ul>
            {g.items.map((f, i) => {
              const where = findingLocation(f)
              return (
                <li key={i}>
                  <strong>{f.title}</strong>{' '}
                  <span className="muted">
                    · {f.agent}
                    {where ? ` · ${where}` : ''}
                  </span>
                  {f.detail && (
                    <details>
                      <summary>Detail</summary>
                      <pre className="workflow-finding-detail">{f.detail}</pre>
                    </details>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** Who answered a Request decision step, and the answer's label (the record keeps only its key) */
function AnsweredLine({ run, row }: { run: WorkflowRun; row: StepRow }): React.JSX.Element {
  const label = requestAnswerLabel(run, row)
  return (
    <div className="workflow-request-record">
      {label !== null && <span className="workflow-request-picked">“{label}”</span>}
      <span className="muted workflow-request-answered">{answeredByText(row.answeredBy ?? '', row.answeredByAgent)}</span>
    </div>
  )
}

function StepFields({ title, fields }: { title: string; fields: StepField[] }): React.JSX.Element | null {
  if (fields.length === 0) return null
  return (
    <div className="workflow-step-fields-group">
      <span className="muted workflow-step-fields-title">{title}</span>
      <dl className="workflow-step-fields">
        {fields.map((f) => (
          <div key={f.name} className="workflow-step-field">
            <dt>{f.name}</dt>
            <dd>
              {f.text === '' ? (
                <span className="muted">nothing</span>
              ) : f.long ? (
                <details>
                  <summary>
                    {f.text.split('\n').length} line{f.text.split('\n').length === 1 ? '' : 's'}
                  </summary>
                  <pre>{f.text}</pre>
                </details>
              ) : (
                <code>{f.text}</code>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** A Decide step's record: who answered, the probabilities as bars (each with its percent as text), what a low confidence did, its reason, token usage, and the state it sent (folded). The record holds no secrets. */
function DecisionDetail({ row }: { row: StepRow }): React.JSX.Element | null {
  const catalog = useAgentCatalog()
  const d = row.decision
  if (!d) return null
  const reason = row.outputs.find((f) => f.name === 'reason')?.text ?? ''
  const bars = decisionBars(d.probabilities, row.answer, row.port)
  const low = decisionConfidenceLine(d, row.port)
  const usage = decisionUsageText(d)
  return (
    <div className="wf-decision">
      <span className="muted wf-decision-provider">{decisionProviderLine(d, (id) => catalog.label(id), row.error, row.answer)}</span>
      {bars.length > 0 && (
        <ul className="wf-decision-bars" aria-label="How likely each answer was">
          {bars.map((b) => (
            <li key={b.key} className={b.chosen ? 'chosen' : undefined}>
              <code>{b.key}</code>
              <span className="wf-decision-bar" aria-hidden="true">
                <span style={{ width: b.percent }} />
              </span>
              <span className="wf-decision-percent">
                {b.percent}
                {b.note}
              </span>
            </li>
          ))}
        </ul>
      )}
      {low && <span className="wf-decision-low">{low}</span>}
      {reason !== '' && <span className="wf-decision-reason">“{reason}”</span>}
      {usage && <span className="muted wf-decision-usage">{usage}</span>}
      <details className="wf-decision-state">
        <summary>What it sent</summary>
        <pre>{JSON.stringify(d.state, null, 2)}</pre>
      </details>
    </div>
  )
}

interface StepRecordProps {
  run: WorkflowRun
  row: StepRow
  /** Its place among the run's records */
  index: number
  last: boolean
  /** Its card is the one picked */
  picked: boolean
  /** Not 0, and new each time its card is picked on the canvas: unfold it; the first record of that step scrolls into view. Back to 0 once that is done (RunDetail's onRevealed), so a record mounted later does not do it again */
  reveal: number
  /** The first record of its step (a loop gives a step several) */
  first: boolean
  /** Its head was clicked: pick its card */
  onPick(nodeId: string): void
  /** Run handling (the server's workflowRunHandling): the ⋯ menu and its question show */
  handling: boolean
  /** The workflow's version now: Run from here's question names it */
  currentVersion: number
  offline: boolean
  /** A hand action was sent: fetch the run once more */
  onChanged(): void
}

/** One step's record, folded to its head: when it ran, how it left, its agents and findings; unfolded, its sessions, what it read, decided, found, took in and gave out */
export function StepRecord({ run, row: s, index, last, picked, reveal, first, onPick, handling, currentVersion, offline, onChanged }: StepRecordProps): React.JSX.Element {
  const terminals = useAppStore((st) => st.terminals)
  const showWorkflow = useAppStore((st) => st.showWorkflow)
  const [open, setOpen] = useState(() => stepRecordOpen(s.status, picked, last, s.setAside === true))
  const hand = useStepHandling(run, index, onChanged)
  const root = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (reveal === 0) return
    setOpen(true)
    if (first) root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [reveal, first])
  const reads = readsText(s.reads, at)
  // W7a: "2 of 3 done": the run's wait belongs to its last step only
  const agentsText = agentsLabel(run.steps[index], last ? run.wait : undefined)
  const session = s.sessionId !== undefined && Object.hasOwn(terminals, s.sessionId) ? s.sessionId : null
  const agents = (s.agents ?? []).filter((a) => Object.hasOwn(terminals, a.sessionId))
  // Run workflow: the run this step started
  const child = childRunOf(run.steps[index])
  return (
    <li ref={root} className={`workflow-run-step ${s.status}${picked ? ' picked' : ''}${s.setAside ? ' set-aside' : ''}`} data-node={s.nodeId}>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        {/* A click folds or unfolds it and picks its card, both */}
        <summary className="workflow-step-head" onClick={() => onPick(s.nodeId)}>
          <WorkflowMark status={s.status} label={STEP_STATUS_WORDS[s.status]} />
          <strong>{s.label}</strong> <code>{s.nodeId}</code>
          {s.setAside && (
            <span className="wf-step-aside" title="Kept in the run's history: it no longer counts (retried, or the run ran again from here or before it)">
              Set aside
            </span>
          )}
          <span className="muted">
            {when(s.startedAt)}
            {s.endedAt !== undefined ? ` – ${at(s.endedAt)}` : ''}
            {s.port ? ` · left by ${s.port}` : ''}
            {agentsText ? ` · ${agentsText}` : ''}
            {s.findingsText ? ` · ${s.findingsText}` : ''}
            {s.fixed ? ` · ${s.fixed}` : ''}
          </span>
          {s.server && <span className={`muted wf-step-server${s.server.endsWith(' offline') ? ' offline' : ''}`}>· {s.server}</span>}
          {s.manual && <span className="muted wf-step-manual">· {s.manual}</span>}
          {handling && <StepMenu run={run} index={index} label={s.label} offline={offline} handling={hand} />}
        </summary>
        <div className="workflow-step-body">
          {(session !== null || agents.length > 0 || child !== null) && (
            <div className="workflow-step-sessions">
              {session !== null && (
                <button type="button" className="link-button" onClick={() => revealTerminal(session)}>
                  Show session
                </button>
              )}
              {agents.map((a) => (
                <button key={a.key} type="button" className="link-button" onClick={() => revealTerminal(a.sessionId)}>
                  Show {a.key}
                </button>
              ))}
              {child !== null && (
                <button type="button" className="link-button" onClick={() => showWorkflow(child.workflowId, child.runId)}>
                  {child.label}
                </button>
              )}
            </div>
          )}
          {reads && <div className="muted workflow-step-reads">{reads}</div>}
          {s.error && <div className="error-text">{s.error}</div>}
          {s.findings && <FindingsList groups={s.findings} />}
          {s.decision && <DecisionDetail row={s} />}
          {s.answeredBy !== undefined && <AnsweredLine run={run} row={s} />}
          <StepFields title="Inputs" fields={s.inputs} />
          <StepFields title="Outputs" fields={s.outputs} />
        </div>
      </details>
      {handling && <StepAskPanel run={run} index={index} label={s.label} currentVersion={currentVersion} offline={offline} handling={hand} />}
    </li>
  )
}
