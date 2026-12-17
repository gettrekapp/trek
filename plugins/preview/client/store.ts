// The preview plugin's state in a project window (hosted previews P3): this project's records (by
// repository + branch), the last status asked for each, the action running from this window, the
// last error per branch, and the account. The Runtime resets it when it mounts and unmounts.
import { create } from 'zustand'
import type { PreviewAccount, PreviewRecordView, PreviewStatus } from '../shared/types.ts'

export type PreviewAction = 'deploy' | 'delete'

interface Values {
  records: Record<string, PreviewRecordView>
  statuses: Record<string, { status: PreviewStatus; at: number }>
  /** When each branch's status was last asked for (answered or not), by key */
  askedAt: Record<string, number>
  busy: Record<string, PreviewAction>
  errors: Record<string, string>
  account: PreviewAccount | null
}

interface State extends Values {
  setRecords(records: Record<string, PreviewRecordView>): void
  setStatus(key: string, status: PreviewStatus, at?: number): void
  /** Forgets the branch's record, status and last ask (the server says it has none) */
  dropRecord(key: string): void
  setAsked(key: string, at?: number): void
  /** Forgets every status and ask (the account changed: the answers may differ now) */
  forgetStatuses(): void
  setBusy(key: string, action: PreviewAction | null): void
  setError(key: string, message: string | null): void
  setAccount(account: PreviewAccount | null): void
  reset(): void
}

const empty = (): Values => ({ records: {}, statuses: {}, askedAt: {}, busy: {}, errors: {}, account: null })

const without = <T>(map: Record<string, T>, key: string): Record<string, T> => {
  const next = { ...map }
  delete next[key]
  return next
}

export const usePreviewStore = create<State>((set) => ({
  ...empty(),
  setRecords: (records) =>
    set((s) => {
      if (JSON.stringify(s.records) === JSON.stringify(records)) return s
      const statuses: Values['statuses'] = {}
      for (const [k, v] of Object.entries(s.statuses)) if (records[k]) statuses[k] = v
      const askedAt: Values['askedAt'] = {}
      for (const [k, v] of Object.entries(s.askedAt)) if (records[k]) askedAt[k] = v
      return { records, statuses, askedAt }
    }),
  setStatus: (key, status, at = Date.now()) => set((s) => ({ statuses: { ...s.statuses, [key]: { status, at } } })),
  dropRecord: (key) => set((s) => ({ records: without(s.records, key), statuses: without(s.statuses, key), askedAt: without(s.askedAt, key) })),
  setAsked: (key, at = Date.now()) => set((s) => ({ askedAt: { ...s.askedAt, [key]: at } })),
  forgetStatuses: () => set({ statuses: {}, askedAt: {} }),
  setBusy: (key, action) => set((s) => ({ busy: action ? { ...s.busy, [key]: action } : without(s.busy, key) })),
  setError: (key, message) => set((s) => ({ errors: message ? { ...s.errors, [key]: message } : without(s.errors, key) })),
  setAccount: (account) => set({ account }),
  reset: () => set(empty())
}))
