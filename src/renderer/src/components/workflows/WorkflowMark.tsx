// src/renderer/src/components/workflows/WorkflowMark.tsx
/**
 * A run's or step's state: a dot, a spinner while running (the automation marks' shapes). `decorative`:
 * the same word is written right beside it, so assistive tech is not told twice (the tooltip stays).
 */
export function WorkflowMark({ status, label, decorative }: { status: string; label: string; decorative?: boolean }): React.JSX.Element {
  if (decorative) return <span className={`workflow-mark ${status}`} aria-hidden="true" title={label} />
  return <span className={`workflow-mark ${status}`} role="img" aria-label={label} title={label} />
}
