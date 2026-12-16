// The learn plugin's notice, bottom right of the project window (overlay slot); it may carry one button.
// While mounted it shows a suggestion pass's end (with Review).
import { useEffect, useSyncExternalStore } from 'react'
import { usePluginHost } from '../../../src/shared/plugins/client.ts'
import { notices, watchFinished } from './notice.ts'

export function LearnNotice(): React.JSX.Element | null {
  const host = usePluginHost()
  useEffect(() => watchFinished(host, notices.show), [host])
  const notice = useSyncExternalStore(notices.subscribe, notices.current)
  if (!notice) return null
  return (
    <div key={notice.id} className="learn-notice" role="status">
      {notice.text}
      {notice.action && (
        <button className="btn btn-ghost learn-notice-action" onClick={notice.action.run}>
          {notice.action.label}
        </button>
      )}
    </div>
  )
}
