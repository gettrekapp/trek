// src/renderer/src/components/workflows/StepRecord.tsx
import type { WorkflowRun } from '../../../../shared/model/workflows'
import { findingLocation, type FindingGroup } from '../../../../shared/workflows/findings.ts'
import { useAgentCatalog } from '../../agents'
import { answeredByText, decisionBars, decisionConfidenceLine, decisionProviderLine, decisionUsageText, requestAnswerLabel, type StepField, type StepRow } from '../../workflowRuns'

/** W7b: what a step's agents reported, by severity: each finding's title, agent and place; its detail folded */
export function FindingsList({ groups }: { groups: FindingGroup[] }): React.JSX.Element {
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
export function AnsweredLine({ run, row }: { run: WorkflowRun; row: StepRow }): React.JSX.Element {
  const label = requestAnswerLabel(run, row)
  return (
    <div className="workflow-request-record">
      {label !== null && <span className="workflow-request-picked">“{label}”</span>}
      <span className="muted workflow-request-answered">{answeredByText(row.answeredBy ?? '', row.answeredByAgent)}</span>
    </div>
  )
}

export function StepFields({ title, fields }: { title: string; fields: StepField[] }): React.JSX.Element | null {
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
export function DecisionDetail({ row }: { row: StepRow }): React.JSX.Element | null {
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
