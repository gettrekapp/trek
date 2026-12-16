// Suggest improvements' trek-dev MCP tools (learn plugin): list_suggestions, suggest_improvement and finish_suggesting,
// only for a running suggestion session (its $TREK_TERMINAL_ID). A workflow is saved (off) when suggested; the
// other drafts wait for the user's Accept.
import { pluginError, type PluginMcpTool, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SUGGESTION_LIMITS, SUGGESTION_TARGETS, type Suggestion, type SuggestionDraft } from '../shared/suggestions.ts'
import { checkSuggestionInput } from './drafts.ts'
import type { SuggestionStore } from './suggestionStore.ts'
import type { Passes } from './passes.ts'

const TERMINAL = { type: 'string', description: 'Your session id: $TREK_TERMINAL_ID' }
const NOT_SUGGEST = 'Only a suggestion session (started by Suggest improvements) can do this'

export function suggestTools(deps: { host: Pick<ServerPluginHost, 'session' | 'emit' | 'addWorkflow'>; suggestions: SuggestionStore; passes: Passes }): PluginMcpTool[] {
  const { host, suggestions, passes } = deps
  const suggestPass = (projectId: string, terminalId: unknown) => {
    const { sessionId } = host.session(projectId, terminalId)
    const pass = passes.byTerminal(projectId, sessionId)
    if (!pass || pass.mode !== 'suggest') throw pluginError('BAD_REQUEST', NOT_SUGGEST)
    return pass
  }
  return [
    {
      definition: {
        name: 'list_suggestions',
        description: "Suggestion sessions only: this project's suggestions so far (open, accepted, dismissed), to avoid repeating one.",
        inputSchema: { type: 'object', properties: { terminalId: TERMINAL }, required: ['terminalId'] }
      },
      call: (args, { projectId }) => {
        suggestPass(projectId, args.terminalId)
        return suggestions.list(projectId).map(({ id, target, title, status, why }) => ({ id, target, title, status, why }))
      }
    },
    {
      definition: {
        name: 'suggest_improvement',
        description:
          'Suggestion sessions only: suggest one new quick button, workflow, automation, session type or task, with the pattern you saw and a draft. A workflow is saved at once, switched off; the others wait for the user to accept them.',
        inputSchema: {
          type: 'object',
          properties: {
            terminalId: TERMINAL,
            target: { type: 'string', enum: [...SUGGESTION_TARGETS] },
            title: { type: 'string', description: `At most ${SUGGESTION_LIMITS.title} characters` },
            why: { type: 'string', description: `Markdown, at most ${SUGGESTION_LIMITS.why} characters: the pattern, how often, and the existing item it would replace` },
            evidence: {
              type: 'array',
              description: `At most ${SUGGESTION_LIMITS.evidence}`,
              items: {
                type: 'object',
                properties: { sessionId: { type: 'string' }, title: { type: 'string' }, excerpt: { type: 'string', description: `At most ${SUGGESTION_LIMITS.excerpt} characters` } },
                required: ['sessionId', 'title', 'excerpt']
              }
            },
            draft: {
              type: 'object',
              description:
                'quick-button: { list: "worktree"|"global", label (≤40), text }; automation: { name (≤80), prompt, cron (five fields), timezone? }; session-type: { name, systemPrompt?, initialMessage? }; task: { title, details? }; workflow: the whole workflow as save_workflow takes it (no id)'
            }
          },
          required: ['terminalId', 'target', 'title', 'why', 'draft']
        }
      },
      call: async (args, { projectId }) => {
        const pass = suggestPass(projectId, args.terminalId)
        if (pass.saved.size >= SUGGESTION_LIMITS.perPass) throw pluginError('BAD_REQUEST', `At most ${SUGGESTION_LIMITS.perPass} suggestions per pass: call finish_suggesting`)
        const input = checkSuggestionInput(args)
        const at = new Date().toISOString()
        const source = { worktreeId: pass.worktreeId, branch: pass.branch, at }
        let saved: Suggestion
        let extra: Record<string, unknown> = {}
        if (input.target === 'workflow') {
          const wf = await host.addWorkflow(projectId, input.draft as Record<string, unknown>)
          saved = suggestions.add(projectId, {
            target: 'workflow',
            title: input.title,
            why: input.why,
            evidence: input.evidence,
            draft: { workflowId: wf.id, name: wf.name, steps: wf.steps },
            status: 'accepted',
            applied: { id: wf.id, at },
            source
          })
          extra = { workflowId: wf.id, problems: wf.problems, note: 'Saved switched off on the Workflows page; the user turns it on (and fixes any problems listed).' }
        } else {
          saved = suggestions.add(projectId, { target: input.target, title: input.title, why: input.why, evidence: input.evidence, draft: input.draft as SuggestionDraft, status: 'open', source })
        }
        passes.counted(projectId, pass.terminalId, saved.id, saved.target)
        host.emit(projectId, 'changed', { projectId })
        return { id: saved.id, status: saved.status, ...extra }
      }
    },
    {
      definition: {
        name: 'finish_suggesting',
        description: 'Suggestion sessions only: call once when done; marks the sessions read as suggested from.',
        inputSchema: { type: 'object', properties: { terminalId: TERMINAL, summary: { type: 'string' } }, required: ['terminalId', 'summary'] }
      },
      call: (args, { projectId }) => {
        const pass = suggestPass(projectId, args.terminalId)
        const { counts, sessions } = passes.finish(projectId, pass.terminalId, typeof args.summary === 'string' ? args.summary : '')
        return { ...counts, sessions }
      }
    }
  ]
}
