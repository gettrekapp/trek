// The preview plugin's refreshes (hosted previews P3): this project's records (`preview.list`, no
// cloud call) and one branch's status (`preview.status`, a cloud call), each into the store; an
// answer that arrives once the host no longer serves the window is dropped. `dueStatuses` picks the
// branches whose status is due (recorded, a worktree here, its delay past).
import type { ClientPluginHost, PluginRepo } from '../../../src/shared/plugins/client.ts'
import type { PreviewRecordView, PreviewState } from '../shared/types.ts'
import { previewApi } from './api.ts'
import { branchKey, FAST_STATUS_MS, SLOW_STATUS_MS, statusDelayMs, worktreeForBranch } from './model.ts'
import { usePreviewStore, type PreviewAction } from './store.ts'

type Host = Pick<ClientPluginHost, 'projectId' | 'request' | 'isCurrent' | 'repos'>

export async function refreshRecords(host: Host): Promise<void> {
  try {
    const list = await previewApi(host).list()
    if (!host.isCurrent()) return
    const records: Record<string, PreviewRecordView> = {}
    for (const r of list) records[branchKey(r.repoId, r.branch)] = r
    usePreviewStore.getState().setRecords(records)
  } catch {
    // the link is down or the plugin went off: the next tick asks again
  }
}

export async function refreshStatus(host: Host, repoId: string, branch: string): Promise<void> {
  const w = worktreeForBranch(host.repos(), repoId, branch)
  if (!w || !w.id) return
  const key = branchKey(repoId, branch)
  usePreviewStore.getState().setAsked(key)
  try {
    const status = await previewApi(host).status(w.id)
    if (!host.isCurrent()) return
    // The branch may have moved to another worktree while the call ran
    if (worktreeForBranch(host.repos(), repoId, branch)?.id !== w.id) return
    // No record on the server (deleted, or the cloud's TTL): the badge and panel drop it now
    if (status.state === 'none') usePreviewStore.getState().dropRecord(key)
    else usePreviewStore.getState().setStatus(key, status)
  } catch {
    // the server answers offline/signed-out itself; a thrown error is the link: try later
  }
}

export function dueStatuses(
  records: Readonly<Record<string, Pick<PreviewRecordView, 'repoId' | 'branch'>>>,
  statuses: Readonly<Record<string, { status: { state: PreviewState }; at: number }>>,
  busy: Readonly<Record<string, PreviewAction>>,
  repos: readonly Pick<PluginRepo, 'id' | 'worktrees'>[],
  now = Date.now(),
  askedAt: Readonly<Record<string, number>> = usePreviewStore.getState().askedAt
): [string, string][] {
  const due: [string, string][] = []
  for (const [key, r] of Object.entries(records)) {
    if (!worktreeForBranch(repos, r.repoId, r.branch)) continue
    const last = statuses[key]
    // The later of the last answer and the last attempt: a failing call is not retried every tick
    const asked = Math.max(last?.at ?? -Infinity, askedAt[key] ?? -Infinity)
    const delay = last || askedAt[key] === undefined ? statusDelayMs(last?.status.state, busy[key] === 'deploy') : (busy[key] === 'deploy' ? FAST_STATUS_MS : SLOW_STATUS_MS)
    if (asked === -Infinity || now - asked >= delay) due.push([r.repoId, r.branch])
  }
  return due
}
