// The project's lists a workflow's steps may name (W6a): its quick buttons, session types and custom tags, as the
// server checks a save against them (workflowRefsOf). One object while the lists are unchanged, so the problems
// caches and memos keyed on it hold.
import { useMemo } from 'react'
import type { WorkflowRefs } from '../../../shared/model/workflows'
import { workflowRefsOf } from '../../../shared/workflows/validate'
import { useAppStore } from '../store'

export function useWorkflowRefs(): WorkflowRefs {
  const terminalButtons = useAppStore((s) => s.project?.terminalButtons)
  const globalTerminalButtons = useAppStore((s) => s.project?.globalTerminalButtons)
  const sessionTypes = useAppStore((s) => s.project?.sessionTypes)
  const customTags = useAppStore((s) => s.project?.customTags)
  return useMemo(
    () => workflowRefsOf({ terminalButtons, globalTerminalButtons, sessionTypes, customTags }),
    [terminalButtons, globalTerminalButtons, sessionTypes, customTags]
  )
}
