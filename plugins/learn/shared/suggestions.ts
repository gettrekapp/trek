// Suggest improvements (learn plugin): a suggestion's shapes and limits, shared by the server and the client view.
export type SuggestionTarget = 'quick-button' | 'workflow' | 'automation' | 'session-type' | 'task'
export const SUGGESTION_TARGETS: readonly SuggestionTarget[] = ['quick-button', 'workflow', 'automation', 'session-type', 'task']
/** The targets Accept applies; a workflow is saved (off) when it is suggested */
export type EditableTarget = Exclude<SuggestionTarget, 'workflow'>

export type SuggestionStatus = 'open' | 'accepted' | 'dismissed'
export const SUGGESTION_STATUSES: readonly SuggestionStatus[] = ['open', 'accepted', 'dismissed']

export interface QuickButtonDraft { list: 'worktree' | 'global'; label: string; text: string }
export interface AutomationDraft { name: string; prompt: string; cron: string; timezone?: string }
export interface SessionTypeDraft { name: string; systemPrompt: string; initialMessage?: string }
export interface TaskDraft { title: string; details: string }
/** A workflow suggestion's: the workflow saved (off) when it was suggested */
export interface WorkflowDraft { workflowId: string; name: string; steps: number }

export interface DraftByTarget {
  'quick-button': QuickButtonDraft
  workflow: WorkflowDraft
  automation: AutomationDraft
  'session-type': SessionTypeDraft
  task: TaskDraft
}
export type SuggestionDraft = DraftByTarget[SuggestionTarget]

export interface SuggestionEvidence { sessionId: string; title: string; excerpt: string }

export interface Suggestion {
  id: string
  target: SuggestionTarget
  title: string
  /** Markdown: the pattern seen, and the existing item it would replace, if any */
  why: string
  evidence: SuggestionEvidence[]
  draft: SuggestionDraft
  status: SuggestionStatus
  /** What Accept made (a workflow's: the workflow saved when suggested) */
  applied?: { id: string; at: string }
  source: { worktreeId: string; branch: string; at: string }
  createdAt: string
  updatedAt: string
}

export const SUGGESTION_LIMITS = {
  title: 120,
  why: 2000,
  evidence: 5,
  excerpt: 300,
  /** Suggestions one pass may make */
  perPass: 8,
  label: 40,
  /** A prompt, a button's text, a system prompt, a task's details */
  text: 20_000,
  automationName: 80,
  sessionTypeName: 200,
  taskTitle: 200
} as const

/** A target's name, one and many */
export const TARGET_NAMES: Readonly<Record<SuggestionTarget, readonly [string, string]>> = {
  'quick-button': ['quick button', 'quick buttons'],
  workflow: ['workflow', 'workflows'],
  automation: ['automation', 'automations'],
  'session-type': ['session type', 'session types'],
  task: ['task', 'tasks']
}
