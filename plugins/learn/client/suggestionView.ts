// The Suggestions view's pure parts (learn plugin): what a draft shows, its edit form's fields and back, and where an
// accepted suggestion went.
import { describeCron } from '../../../src/shared/cron.ts'
import type { PluginPage } from '../../../src/shared/plugins/client.ts'
import type { AutomationDraft, DraftByTarget, EditableTarget, QuickButtonDraft, SessionTypeDraft, Suggestion, TaskDraft, WorkflowDraft } from '../shared/suggestions.ts'

export interface DraftField { label: string; value: string; mono?: boolean }

const listName = (list: QuickButtonDraft['list']): string => (list === 'global' ? 'Global tabs' : 'Worktree tabs')

export function draftFields(s: Suggestion): DraftField[] {
  switch (s.target) {
    case 'quick-button': {
      const d = s.draft as QuickButtonDraft
      return [{ label: 'Bar', value: listName(d.list) }, { label: 'Label', value: d.label }, { label: 'Text', value: d.text, mono: true }]
    }
    case 'automation': {
      const d = s.draft as AutomationDraft
      // describeCron says "Invalid schedule" for a bad cron rather than throwing
      return [
        { label: 'Name', value: d.name },
        { label: 'Schedule', value: `${d.cron} — ${describeCron(d.cron)}${d.timezone ? ` (${d.timezone})` : ''}` },
        { label: 'Prompt', value: d.prompt, mono: true }
      ]
    }
    case 'session-type': {
      const d = s.draft as SessionTypeDraft
      return [
        { label: 'Name', value: d.name },
        ...(d.systemPrompt ? [{ label: 'System prompt', value: d.systemPrompt, mono: true }] : []),
        ...(d.initialMessage ? [{ label: 'First message', value: d.initialMessage, mono: true }] : [])
      ]
    }
    case 'task': {
      const d = s.draft as TaskDraft
      return [{ label: 'Title', value: d.title }, ...(d.details ? [{ label: 'Details', value: d.details }] : [])]
    }
    case 'workflow': {
      const d = s.draft as WorkflowDraft
      return [{ label: 'Workflow', value: `${d.name} (${d.steps} ${d.steps === 1 ? 'step' : 'steps'}, saved off)` }]
    }
  }
}

/** An edit form's values: every field a string */
export type DraftForm = Record<string, string>

/** Each editable target's form fields, in order, with their labels and whether they are long text */
export const FORM_FIELDS: Readonly<Record<EditableTarget, readonly { key: string; label: string; long?: boolean }[]>> = {
  'quick-button': [{ key: 'list', label: 'Bar' }, { key: 'label', label: 'Label' }, { key: 'text', label: 'Text', long: true }],
  automation: [{ key: 'name', label: 'Name' }, { key: 'cron', label: 'Schedule (cron)' }, { key: 'timezone', label: 'Timezone' }, { key: 'prompt', label: 'Prompt', long: true }],
  'session-type': [{ key: 'name', label: 'Name' }, { key: 'systemPrompt', label: 'System prompt', long: true }, { key: 'initialMessage', label: 'First message', long: true }],
  task: [{ key: 'title', label: 'Title' }, { key: 'details', label: 'Details', long: true }]
}

export function draftForm<T extends EditableTarget>(target: T, draft: DraftByTarget[T]): DraftForm {
  const d = draft as unknown as Record<string, unknown>
  return Object.fromEntries(FORM_FIELDS[target].map(({ key }) => [key, typeof d[key] === 'string' ? (d[key] as string) : '']))
}

/** The draft a form gives (empty or whitespace-only optional fields left out; the timezone trimmed); the server checks it (learn.updateSuggestion) */
export function formDraft<T extends EditableTarget>(target: T, form: DraftForm): DraftByTarget[T] {
  const v = (k: string): string => form[k] ?? ''
  const t: EditableTarget = target
  if (t === 'quick-button') return { list: v('list') === 'global' ? 'global' : 'worktree', label: v('label'), text: v('text') } as DraftByTarget[T]
  if (t === 'automation') {
    const timezone = v('timezone').trim()
    return { name: v('name'), prompt: v('prompt'), cron: v('cron'), ...(timezone ? { timezone } : {}) } as DraftByTarget[T]
  }
  // A whitespace-only first message is left out; a real one keeps its own spacing
  if (t === 'session-type') return { name: v('name'), systemPrompt: v('systemPrompt'), ...(v('initialMessage').trim() ? { initialMessage: v('initialMessage') } : {}) } as DraftByTarget[T]
  return { title: v('title'), details: v('details') } as DraftByTarget[T]
}

/** Where an accepted suggestion went, and the page that shows it (null: none to open) */
export function appliedLink(s: Suggestion): { text: string; page: PluginPage | null } | null {
  if (s.status !== 'accepted') return null
  switch (s.target) {
    case 'automation': return { text: 'Added, off — open Automations', page: 'automations' }
    case 'workflow': return { text: 'Saved off — open Workflows', page: 'workflows' }
    case 'task': return { text: 'Added — open Tasks', page: 'tasks' }
    case 'quick-button': return { text: `Added to ${(s.draft as QuickButtonDraft).list === 'global' ? 'Global' : 'worktree'} tabs' button bar`, page: null }
    case 'session-type': return { text: 'Added to the + menu', page: null }
  }
}
