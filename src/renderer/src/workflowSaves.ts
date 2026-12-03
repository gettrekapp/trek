// The window's one workflow save queue (workflowSaveQueue.ts), on the store's workflows and the
// window's backend. Every save the Workflows page makes goes through it, keyed by workflow id.
import { getBackend } from './backend'
import { useAppStore } from './store'
import { createSaveQueue } from './workflowSaveQueue'

export const workflowSaves = createSaveQueue({
  latest: (workflowId) => useAppStore.getState().project?.workflows?.find((w) => w.id === workflowId),
  send: (draft, expectedVersion) => getBackend().workflows.save(draft, { expectedVersion })
})
