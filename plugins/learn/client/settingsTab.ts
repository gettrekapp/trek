// Which tab Learn's settings show (Knowledge or Suggestions), one per window: the notice's Review sets it before
// opening the settings. Pure; LearnSettings.tsx reads it.
export type LearnTab = 'knowledge' | 'suggestions'

let tab: LearnTab = 'knowledge'
const listeners = new Set<() => void>()

export const learnTab = {
  current: (): LearnTab => tab,
  set(next: LearnTab): void {
    if (next === tab) return
    tab = next
    listeners.forEach((l) => l())
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
}
