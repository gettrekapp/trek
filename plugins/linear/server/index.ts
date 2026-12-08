// The Linear plugin's server half (plugin system phase 2; phase 5b's linear.*): the server's API
// key, issue lookups, its tickets (set_worktree_ticket), their statuses for workflows (W3b) and its
// workspace setting's check, its search for the any-ticket trigger (W7c), and the worktree header's status and assignee
// chips. Wire names unchanged: `linear.status`, `linear.setKey`, `linear.clearKey`, `linear.issues`; new: `linear.issue`,
// `linear.setState`, `linear.setAssignee`.
import { defineServerPlugin, optionalFlag, pluginError, requireApiKey, type ServerPluginHost, type TicketWriter } from '../../../src/shared/plugins/server.ts'
import { LINEAR_MANIFEST } from '../manifest.ts'
import { WORKSPACE_SETTING, linearTickets, workspaceProblem } from '../shared/ticket.ts'
import { createLinearService } from './linearService.ts'

const MAX_IDS = 500
const MAX_ID = 64

function requireIssueIds(value: unknown): string[] {
  const bad = (message: string): Error => pluginError('BAD_REQUEST', message)
  if (!Array.isArray(value)) throw bad('ids must be an array of strings')
  if (value.length > MAX_IDS) throw bad(`ids: at most ${MAX_IDS}`)
  for (const id of value) if (typeof id !== 'string' || id.length > MAX_ID) throw bad(`ids must be strings of at most ${MAX_ID} characters`)
  return value as string[]
}

export function setupLinear(host: ServerPluginHost, options: { fetch?: typeof fetch } = {}) {
  const linear = createLinearService({ key: host.secret('linear'), endpoint: host.testEndpoint('TREK_SERVER_LINEAR_URL'), fetch: options.fetch })
  // Workflows W3b: Set ticket status and its status list; W3c: the linked tickets' statuses for the ticket watcher
  const ticketWriter: TicketWriter = {
    id: linearTickets.id,
    listStatuses: (signal) => linear.workflowStates(signal),
    setStatus: (ticketId, status, signal) => linear.setStatus(ticketId, status, signal),
    // Set ticket assignee: me, nobody or a team member by name or email
    setAssignee: (ticketId, to, signal) => linear.setAssignee(ticketId, to, signal),
    // Workflows W3c: the ticket watcher's read of linked tickets' statuses
    statusesOf: (ids, signal) => linear.statusesOf(ids, signal),
    // Workflows W5: a step reading its ticket's details (ticket.title, ticket.statusKind …)
    detailsOf: (ids, signal) => linear.detailsOf(ids, signal),
    // Workflows W7c: the ticket trigger for any ticket (issues in some states, mine only if asked)
    search: (filter, signal) => linear.search(filter, signal)
  }
  return {
    handlers: {
      status: () => ({ hasKey: linear.hasKey() }),
      // Linear's own refusal is `{ ok: false }` (nothing changed); the secrets file failing throws.
      setKey: async (p: Record<string, unknown>) => {
        const apiKey = requireApiKey(p.apiKey)
        const ifAbsent = optionalFlag(p.ifAbsent, 'ifAbsent')
        const result = await linear.setKey(apiKey, { ifAbsent })
        if (result.ok) host.changed()
        return result
      },
      clearKey: () => {
        linear.clearKey()
        host.changed()
        return null
      },
      issues: (p: Record<string, unknown>) => linear.issues(requireIssueIds(p.ids)),
      // The worktree header's status and assignee chips (the service checks each argument's type)
      issue: (p: Record<string, unknown>) => linear.issueDetail(p.id as string),
      setState: (p: Record<string, unknown>) => linear.setIssueState(p.id as string, p.stateId as string),
      // assigneeId: a user's id, or null to unassign (absent is not null: BAD_REQUEST)
      setAssignee: (p: Record<string, unknown>) => linear.setIssueAssignee(p.id as string, p.assigneeId === null ? null : (p.assigneeId as string))
    },
    ticketProvider: linearTickets,
    ticketWriter,
    checkProjectSetting: (key: string, value: string) => (key === WORKSPACE_SETTING ? workspaceProblem(value) : null)
  }
}

export const linearServerPlugin = defineServerPlugin({
  manifest: LINEAR_MANIFEST,
  setup: (host) => setupLinear(host)
})
