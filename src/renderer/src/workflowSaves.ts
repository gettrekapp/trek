// The window's one workflow save queue (workflowSaveQueue.ts), on the store's workflows and the
// window's backend. Every save the Workflows page makes goes through it, keyed by workflow id.
import { getBackend } from './backend'
import { useAppStore } from './store'
import { createSaveQueue } from './workflowSaveQueue'

export const workflowSaves = createSaveQueue({
  latest: (workflowId) => useAppStore.getState().project?.workflows?.find((w) => w.id === workflowId),
  send: (draft, expectedVersion) => getBackend().workflows.save(draft, { expectedVersion })
})

/**
 * The workflows this window deleted, for the window's life (ids are never reused): a field editor's
 * edit still pending when its workflow is deleted here is dropped without the "not saved" dialog,
 * and the page shows no "isn't here any more" for it.
 */
export const deletedHere = new Set<string>()
