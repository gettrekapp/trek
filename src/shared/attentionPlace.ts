// Where an attention entry lives, in words: shared by main's notification text
// and a window's notifications menu, so both say the same. Pure.
import type { AttentionItem } from './types.ts'

/** "Demo · Build box", with " · Global" for a Global panel session; the server alone without a project name. A workflow decision without a worktree is the project's. */
export function attentionPlace(item: Pick<AttentionItem, 'projectName' | 'serverName' | 'worktreeId' | 'workflowDecision'>): string {
  const where = item.projectName ? `${item.projectName} · ${item.serverName}` : item.serverName
  return item.worktreeId === null && !item.workflowDecision ? `${where} · Global` : where
}
