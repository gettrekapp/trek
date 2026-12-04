// Where each screen of a project is: everything about one project lives under
// app/project/[serverId]/[projectId]/ so a wide window can show it beside the project's sidebar.
// Every push to a project's screen goes through these. Pure.
import { branchParam } from './history.ts'

const P = '/project/[serverId]/[projectId]' as const
type Base = { serverId: string; projectId: string }

export const projectRoute = (serverId: string, projectId: string) => ({ pathname: P, params: { serverId, projectId } as Base })
export const worktreeRoute = (serverId: string, projectId: string, worktreeId: string) => ({ pathname: `${P}/worktree/[worktreeId]` as const, params: { serverId, projectId, worktreeId } })
export const sessionRoute = (serverId: string, projectId: string, sessionId: string) => ({ pathname: `${P}/session/[sessionId]` as const, params: { serverId, projectId, sessionId } })
export const changesRoute = (serverId: string, projectId: string, worktreeId: string) => ({ pathname: `${P}/changes/[worktreeId]` as const, params: { serverId, projectId, worktreeId } })
export const simulatorRoute = (serverId: string, projectId: string, worktreeId: string) => ({ pathname: `${P}/simulator/[worktreeId]` as const, params: { serverId, projectId, worktreeId } })
export const historyRoute = (serverId: string, projectId: string, repoId: string, branch: string) => ({ pathname: `${P}/history/[repoId]` as const, params: { serverId, projectId, repoId, branch: branchParam(branch) } })
export const addWorktreeRoute = (serverId: string, projectId: string, repoId: string) => ({ pathname: `${P}/add-worktree/[repoId]` as const, params: { serverId, projectId, repoId } })
export const automationsRoute = (serverId: string, projectId: string) => ({ pathname: `${P}/automations` as const, params: { serverId, projectId } as Base })
export const automationRoute = (serverId: string, projectId: string, automationId: string) => ({ pathname: `${P}/automation/[automationId]` as const, params: { serverId, projectId, automationId } })
export const workflowsRoute = (serverId: string, projectId: string) => ({ pathname: `${P}/workflows` as const, params: { serverId, projectId } as Base })
/** A workflow; `worktreeId`: the worktree its Run sheet starts on */
export const workflowRoute = (serverId: string, projectId: string, workflowId: string, worktreeId?: string) => ({
  pathname: `${P}/workflow/[workflowId]` as const,
  params: { serverId, projectId, workflowId, ...(worktreeId ? { worktreeId } : {}) }
})
export const workflowRunRoute = (serverId: string, projectId: string, runId: string) => ({ pathname: `${P}/workflow-run/[runId]` as const, params: { serverId, projectId, runId } })

export type SessionRoute = ReturnType<typeof sessionRoute>
export type WorktreeRoute = ReturnType<typeof worktreeRoute>
export type WorkflowRunRoute = ReturnType<typeof workflowRunRoute>

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

/**
 * Whether going to `target` leaves the project now open: `segments` are the focused route's
 * (expo-router's useSegments), `current` its params. A project's stack is one navigator for every
 * project, so a screen of another project must not be pushed into it. Pure.
 */
export function leavesProject(
  segments: readonly string[],
  current: Record<string, string | string[] | undefined>,
  target: { params: { serverId: string; projectId: string } }
): boolean {
  if (segments[0] !== 'project') return false
  return first(current.serverId) !== target.params.serverId || first(current.projectId) !== target.params.projectId
}

/**
 * Whether the focused route (`segments` and `current` params, as for leavesProject) is `target`'s
 * screen with its params: a sidebar pick of the screen already shown leaves the pane as it is. Pure.
 */
export function showsRoute(
  segments: readonly string[],
  current: Record<string, string | string[] | undefined>,
  target: { pathname: string; params: Record<string, string> }
): boolean {
  if (segments[0] !== 'project') return false
  // The target's path after /project/[serverId]/[projectId]; an index route has no segment of its own.
  const screen = target.pathname.split('/').slice(4)
  if (segments.length !== 3 + screen.length || screen.some((s, i) => segments[3 + i] !== s)) return false
  return Object.entries(target.params).every(([k, v]) => first(current[k]) === v)
}
