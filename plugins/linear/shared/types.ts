// The Linear plugin's wire types (phase 5b's linear.*, unchanged on the wire).
import type { TicketPullRequest } from '../../../src/shared/plugins/server.ts'

/** A Linear issue's live title and workflow state, fetched for ticket chips. */
export interface LinearIssue {
  identifier: string
  title: string
  url: string
  /** Workflow state, e.g. "In Progress" */
  status: string
  /** Linear's state category: triage, backlog, unstarted, started, completed, canceled */
  statusType: string
  /** Hex color Linear uses for the state */
  statusColor: string
}

/** `present`: a set-if-absent (the app's hand-over) found a key already stored, and kept it. */
export type LinearKeyResult = { ok: true; user: string } | { ok: false; error: string; present?: true }

/** A workflow state of an issue's team (the worktree's status chip) */
export interface LinearState {
  id: string
  name: string
  /** triage, backlog, unstarted, started, completed, canceled */
  type: string
  color: string
}

/** A Linear user (the worktree's assignee chip): display name, else full name */
export interface LinearUser {
  id: string
  name: string
}

/** One issue for the worktree's status and assignee chips: its state and assignee, and its team's states and active members */
export interface LinearIssueDetail {
  identifier: string
  title: string
  url: string
  state: LinearState
  assignee: LinearUser | null
  /** Linear's order: backlog, unstarted, started, completed, canceled, then any other; by position within one */
  states: LinearState[]
  /** Active members, by name */
  members: LinearUser[]
  /** The issue's attached GitHub pull requests, newest first, each canonical link once (the worktree's PR chips) */
  pullRequests: TicketPullRequest[]
}
