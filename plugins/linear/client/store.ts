// The Linear plugin's state in this window: whether the window's server has a key, and a nudge to look
// the issues up again after the chips changed one.
import { create } from 'zustand'

interface LinearState {
  /** The window's server has a Linear API key (server-wide, not per project) */
  connected: boolean
  setConnected(connected: boolean): void
  /** Bumped when an issue was changed in this window: the Runtime looks the ticket chips' issues up again */
  refreshNonce: number
  requestRefresh(): void
}

export const useLinearStore = create<LinearState>((set) => ({
  connected: false,
  setConnected: (connected) => set({ connected }),
  refreshNonce: 0,
  requestRefresh: () => set((s) => ({ refreshNonce: s.refreshNonce + 1 }))
}))
