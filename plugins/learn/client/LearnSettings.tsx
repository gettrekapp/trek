// Settings → Plugins → Learn: two tabs, the knowledge base and the suggestions. The tab shown is the window's
// (settingsTab.ts), so the notice's Review can pick Suggestions.
import { useSyncExternalStore } from 'react'
import { KnowledgeSettings } from './KnowledgeSettings.tsx'
import { SuggestionsSettings } from './SuggestionsSettings.tsx'
import { learnTab, type LearnTab } from './settingsTab.ts'

const TABS: readonly { id: LearnTab; label: string }[] = [
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'suggestions', label: 'Suggestions' }
]

export function LearnSettings(): React.JSX.Element {
  const tab = useSyncExternalStore(learnTab.subscribe, learnTab.current)
  return (
    <div className="learn-settings">
      <h3>Learn</h3>
      <div className="learn-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`btn ${tab === t.id ? 'btn-accent' : 'btn-ghost'}`} onClick={() => learnTab.set(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'knowledge' ? <KnowledgeSettings /> : <SuggestionsSettings />}
    </div>
  )
}
