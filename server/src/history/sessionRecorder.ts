// Sessions in the project history: started and closed (by the handlers, with the request's
// attribution) and decisions asked (from the activity feed, as the session itself). An automation's
// run tab is left out: its automation.run entry says it. Never throws.
import type { Project } from '../../../src/shared/model/types'
import type { ActivityEvent } from '../../../src/shared/plugins/activity.ts'
import { findSession, type FoundSession } from '../sessions/locate.ts'
import { recordSubject, type Attribution, type Recorder } from './record.ts'
import type { HistoryStore } from './store.ts'

type SessionKind = 'session.started' | 'session.closed' | 'session.decision'

const isRunTab = (found: FoundSession): boolean => found.session.context?.kind === 'automation'

function record(ctx: Recorder, project: Project, found: FoundSession, kind: SessionKind, attribution?: Attribution, now?: number): void {
  if (isRunTab(found)) return
  const branch = found.worktree?.branch
  recordSubject(
    ctx,
    project.id,
    { type: 'session', id: found.session.id, name: found.session.title ?? found.session.id },
    kind,
    found.repo && branch ? { context: { repoId: found.repo.id, branch } } : {},
    attribution,
    now
  )
}

/** After a session started: looked up in `project` as it is now (a function: looked up here, so a project gone meanwhile can't throw out) */
export function recordSessionStarted(ctx: Recorder, projectOf: Project | (() => Project), sessionId: string): void {
  try {
    const project = typeof projectOf === 'function' ? projectOf() : projectOf
    record(ctx, project, findSession(project, sessionId), 'session.started')
  } catch (err) {
    console.warn(`[history] session start not recorded: ${(err as Error).message}`)
  }
}

/** After a session closed; `found` was looked up before the close removed it */
export function recordSessionClosed(ctx: Recorder, project: Project, found: FoundSession): void {
  try {
    record(ctx, project, found, 'session.closed')
  } catch (err) {
    console.warn(`[history] session close not recorded: ${(err as Error).message}`)
  }
}

/** An activity-feed listener: each decision asked, put down to the session that asked it */
export function decisionRecorder(history: HistoryStore, projectOf: (projectId: string) => Project | undefined): (event: ActivityEvent) => void {
  return (event) => {
    if (event.kind !== 'session.decision' || event.state !== 'asked' || event.automation) return
    try {
      const project = projectOf(event.projectId)
      if (!project) return
      const found = findSession(project, event.terminalId)
      record({ history }, project, found, 'session.decision', { actor: { kind: 'mcp', terminalId: found.session.id, sessionTitle: found.session.title } }, event.at)
    } catch {
      // The session (or its project) is gone already: nothing to name
    }
  }
}
