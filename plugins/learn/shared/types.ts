// The knowledge base's shapes and limits (learn plugin), shared by the server and the client view.
export type KnowledgeKind = 'decision' | 'convention'
export const KNOWLEDGE_KINDS: readonly KnowledgeKind[] = ['decision', 'convention']

export interface KnowledgeSource {
  worktreeId: string
  branch: string
  /** Trek's terminalId of the session learned from */
  sessionId: string
  at: string
}

export interface KnowledgeEntry {
  id: string
  kind: KnowledgeKind
  title: string
  body: string
  tags: string[]
  paths: string[]
  sources: KnowledgeSource[]
  status: 'active' | 'superseded'
  supersededBy?: string
  createdAt: string
  updatedAt: string
}

export const LIMITS = { title: 120, body: 4000, tags: 12, tag: 40, paths: 20, path: 300 } as const

/** learn.start's answer */
export type LearnStartResult =
  | { started: true; terminalId: string; sessions: number; skipped: { title: string; reason: string }[] }
  | { started: false; reason: 'nothing-new' | 'no-transcripts' | 'ended'; skipped: { title: string; reason: string }[] }

/** A pass's mode: Learn From (knowledge) or Suggest improvements (suggestions) */
export type PassMode = 'learn' | 'suggest'

/** The `learn.finished` event: a pass's session called finish_learning or finish_suggesting */
export interface PassFinished {
  projectId: string
  worktreeId: string
  branch: string
  mode: PassMode
  /** Saved this pass, by an entry's kind or a suggestion's target */
  counts: Record<string, number>
  sessions: number
}
