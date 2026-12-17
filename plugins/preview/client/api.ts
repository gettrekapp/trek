// The preview plugin's calls on the window's server (hosted previews P3): `preview.*` by the
// worktree's server id. A deploy uploads the worktree: the 30-minute deploy timeout covers the upload (10 minutes), create and deploy (3 minutes each) and the rare re-create path.
import type { ClientPluginHost } from '../../../src/shared/plugins/client.ts'
import type { PreviewAccount, PreviewLogLine, PreviewRecordView, PreviewServiceInfo, PreviewStatus } from '../shared/types.ts'

const DEPLOY_MS = 30 * 60_000
const DELETE_MS = 5 * 60_000

export type TestResult = { ok: true; environments: number } | { ok: false; code: string; message: string }

export interface PreviewApi {
  account(): Promise<PreviewAccount>
  setAccount(url: string, key: string): Promise<unknown>
  clearAccount(): Promise<unknown>
  test(): Promise<TestResult>
  list(): Promise<PreviewRecordView[]>
  deploy(worktreeId: string, overrides?: { service: string; port: number }): Promise<{ deployId: string; url: string }>
  status(worktreeId: string): Promise<PreviewStatus>
  log(worktreeId: string, after: number, deployId?: string): Promise<{ deployId: string | null; lines: PreviewLogLine[]; done: boolean }>
  delete(worktreeId: string): Promise<unknown>
  services(worktreeId: string): Promise<{ composeFiles: string[]; services: PreviewServiceInfo[] }>
}

export function previewApi(host: Pick<ClientPluginHost, 'projectId' | 'request'>): PreviewApi {
  const at = (worktreeId: string) => ({ projectId: host.projectId, worktreeId })
  return {
    account: () => host.request<PreviewAccount>('account', { projectId: host.projectId }),
    setAccount: (url, key) => host.request('setAccount', { projectId: host.projectId, ...(url ? { url } : {}), key }),
    clearAccount: () => host.request('clearAccount', { projectId: host.projectId }),
    test: () => host.request<TestResult>('test', { projectId: host.projectId }, { timeoutMs: 60_000 }),
    list: () => host.request<PreviewRecordView[]>('list', { projectId: host.projectId }),
    deploy: (worktreeId, overrides) => host.request('deploy', { ...at(worktreeId), ...(overrides ?? {}) }, { timeoutMs: DEPLOY_MS }),
    status: (worktreeId) => host.request<PreviewStatus>('status', at(worktreeId)),
    log: (worktreeId, after, deployId) => host.request('log', { ...at(worktreeId), after, ...(deployId ? { deployId } : {}) }),
    delete: (worktreeId) => host.request('delete', at(worktreeId), { timeoutMs: DELETE_MS }),
    services: (worktreeId) => host.request('services', at(worktreeId))
  }
}
