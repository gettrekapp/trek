// A Workflows page field saved as it is edited (Settings tab): draftSaver.ts's rules, its saves
// through the window's save queue (workflowSaves.ts). Key the editor by workflow id: a hook
// instance belongs to one workflow.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Workflow, WorkflowInputDraft, WorkflowProblem } from '../../../shared/model/workflows'
import { getBackend } from '../backend'
import { createDraftSaver, createLostEdits } from '../draftSaver'
import { useAppStore } from '../store'
import { deletedHere, workflowSaves } from '../workflowSaves'
import { saveErrorText } from '../workflows'

export { SAVE_DELAY_MS } from '../draftSaver'

/** The window's dialogs for edits whose save failed once their editor was gone: one per workflow per tick */
const lostEdits = createLostEdits({ show: (title, message) => getBackend().errors.show(title, message) })

export interface DraftValue<T> {
  /** What the field shows */
  value: T
  saving: boolean
  error: string | null
  change(next: T): void
  /** Save now (blur, a select's or checkbox's change) */
  commit(): void
}

export interface DraftValueOptions<T> {
  /** The field's label, for the dialog when its save fails after the editor went away ("Name") */
  field: string
  /** The edit says nothing new over the stored value */
  same(edit: T, stored: T): boolean
  /** The edit may be sent; absent: always */
  ready?(edit: T): boolean
  /** After a save that was sent: its result and the workflow its draft was built from (for saveNotice) */
  onSaved?(result: { version: number; problems: WorkflowProblem[] }, from: Workflow): void
}

/** The workflow at `workflowId`, `stored` its field's value; `build` puts a value into the newest stored workflow (withSettings(latest, { name: value }), say) */
export function useDraftValue<T>(
  workflowId: string,
  stored: T,
  build: (latest: Workflow, value: T) => WorkflowInputDraft | null,
  options: DraftValueOptions<T>
): DraftValue<T> {
  const live = useRef({ workflowId, stored, build, options })
  live.current = { workflowId, stored, build, options }
  const [saver] = useState(() =>
    createDraftSaver<T>({
      stored: () => live.current.stored,
      same: (edit, value) => live.current.options.same(edit, value),
      ready: (edit) => live.current.options.ready?.(edit) ?? true,
      save: async (value) => {
        const { workflowId: id, build: make } = live.current
        const done = await workflowSaves.enqueue(id, (latest) => make(latest, value))
        if (done.sent) live.current.options.onSaved?.(done.result, done.from)
      },
      errorText: (err) => saveErrorText(err) ?? getBackend().errors.inline(err) ?? 'Not saved: the connection dropped',
      // The editor is gone (another workflow chosen, the page closed): a dialog says what was not saved
      lost: (text, value, err) => {
        const { workflowId: id, options: o } = live.current
        // Deleted by this window: the user knows its edits went with it
        if (deletedHere.has(id)) return
        const name = useAppStore.getState().project?.workflows?.find((w) => w.id === id)?.name ?? 'a workflow'
        lostEdits.add(id, { workflow: name, field: o.field, text, value, err })
      }
    })
  )
  const state = useSyncExternalStore(saver.subscribe, saver.state)
  useEffect(() => {
    saver.attach()
    return () => saver.dispose()
  }, [saver])
  return {
    value: state.draft ? state.draft.value : stored,
    saving: state.saving,
    error: state.error,
    change: saver.change,
    commit: saver.commit
  }
}
