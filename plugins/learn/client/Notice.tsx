// The learn plugin's notice, bottom right of the project window (overlay slot).
import { useSyncExternalStore } from 'react'
import { notices } from './notice.ts'

export function LearnNotice(): React.JSX.Element | null {
  const notice = useSyncExternalStore(notices.subscribe, notices.current)
  if (!notice) return null
  return (
    <div key={notice.id} className="learn-notice" role="status">
      {notice.text}
    </div>
  )
}
