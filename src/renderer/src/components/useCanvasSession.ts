// The Editor tab's canvas session (canvasSession.ts) for one workflow, on the store and the window's
// save queue. Key the editor by workflow id: a session belongs to one workflow.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Workflow } from '../../../shared/model/workflows'
import { getBackend } from '../backend'
import type { CanvasSession, CanvasState } from '../canvasSession'
import { createCanvasSession } from '../canvasSession'
import { useAppStore } from '../store'
import { useFeatures } from '../useFeatures'
import { errorCode } from '../v2/errors'
import { graphOf } from '../workflowGraph'
import { deletedHere, workflowSaves } from '../workflowSaves'
import { draftFromWorkflow, saveErrorText, saveNotice } from '../workflows'

const storedWorkflow = (id: string): Workflow | undefined => useAppStore.getState().project?.workflows?.find((w) => w.id === id)

/**
 * `workflow` is the stored workflow as the page has it (a new object on every change: the session
 * hears of it). `onNotice` gets saveNotice's text after each save that went out (null: nothing to say).
 */
export function useCanvasSession(workflow: Workflow, onNotice: (text: string | null) => void): { session: CanvasSession; state: CanvasState } {
  const id = workflow.id
  const notice = useRef(onNotice)
  notice.current = onNotice
  // An older server (no workflowBoard) drops notes and frames: none are sent, so its saves stay as they were
  const boardOn = useRef(false)
  boardOn.current = useFeatures().workflowBoard
  const [session] = useState(() =>
    createCanvasSession({
      // A fresh graph on every call (graphOf clones): the session tells stored graphs apart by identity
      stored: () => {
        const w = storedWorkflow(id)
        return w ? graphOf(w) : undefined
      },
      save: async (pick) => {
        const done = await workflowSaves.enqueue(id, (latest) => {
          const graph = pick(graphOf(latest))
          if (!graph) return null
          const draft = { ...draftFromWorkflow(latest), nodes: graph.nodes, edges: graph.edges }
          return boardOn.current ? { ...draft, notes: graph.notes, frames: graph.frames } : draft
        })
        if (done.sent) notice.current(saveNotice(done.from, {}, done.result.problems))
        return { sent: done.sent }
      },
      errorText: (err) => saveErrorText(err) ?? getBackend().errors.inline(err) ?? 'Not saved: the connection dropped',
      // The tab is gone (another workflow chosen, the page closed): a dialog says what was not saved
      lost: (text, err) => {
        // NOT_FOUND (deleted in another window) is silent on purpose: the page already says it isn't here any more
        if (deletedHere.has(id) || errorCode(err) === 'NOT_FOUND') return
        const name = storedWorkflow(id)?.name ?? 'a workflow'
        getBackend().errors.show('Workflow steps were not saved', `${text}\n\nIn ${name}: the changes to its steps.`)
      }
    })
  )
  useEffect(() => {
    session.storedChanged()
  }, [session, workflow])
  useEffect(() => {
    session.attach()
    return () => session.dispose()
  }, [session])
  const state = useSyncExternalStore(session.subscribe, session.state)
  return { session, state }
}
