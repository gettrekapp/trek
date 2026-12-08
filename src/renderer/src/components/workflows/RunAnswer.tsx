// src/renderer/src/components/workflows/RunAnswer.tsx
import { useRef, useState } from 'react'
import { getBackend } from '../../backend'
import { answerErrorText, type RequestWait } from '../../workflowRuns'
import { when } from './runHooks'

/**
 * A run waiting on your answer (a Request decision step, W2b): its question and one button per answer.
 * The first answer from any window or the phone wins; a later one says so. Only a `decision` wait shows
 * this, and only a server with `workflowRequest` makes one, so it needs no feature check of its own.
 * Once sent, the buttons stay disabled until the run's refetch shows it moved on (this unmounts then).
 */
export function RequestAnswer({ runId, wait, offline, onAnswered }: { runId: string; wait: RequestWait; offline: boolean; onAnswered: () => void }): React.JSX.Element {
  const [sending, setSending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Set on the click itself, so a double click sends once (state lags a render) */
  const sent = useRef(false)
  const answer = async (key: string): Promise<void> => {
    if (sent.current) return
    sent.current = true
    setSending(key)
    setError(null)
    try {
      await getBackend().workflows.runs.answer(runId, wait.nodeId, wait.step, key)
      // Refetch now as well as on the summary's move: "Sending…" stays until a fetch shows the run moved on
      onAnswered()
    } catch (err) {
      setError(answerErrorText(err, getBackend().errors.inline(err)))
      sent.current = false
      setSending(null)
    }
  }
  return (
    <section className="workflow-request" aria-label="Waiting for your answer">
      <p className="workflow-request-question">{wait.question}</p>
      <div className="workflow-request-options" role="group" aria-label="Answers">
        {wait.options.map((o) => (
          <button
            key={o.key}
            type="button"
            className="workflow-request-option"
            data-key={o.key}
            title={o.key}
            disabled={offline || sending !== null}
            onClick={() => void answer(o.key)}
          >
            {sending === o.key ? 'Sending…' : o.label}
          </button>
        ))}
      </div>
      {wait.timeoutAt !== undefined && <span className="muted workflow-request-limit">Times out {when(wait.timeoutAt)}</span>}
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
    </section>
  )
}
