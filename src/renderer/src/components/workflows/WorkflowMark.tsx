// src/renderer/src/components/workflows/WorkflowMark.tsx
/** A run's or step's state: a dot, a spinner while running (the automation marks' shapes) */
export function WorkflowMark({ status, label }: { status: string; label: string }): React.JSX.Element {
  return <span className={`workflow-mark ${status}`} role="img" aria-label={label} title={label} />
}
