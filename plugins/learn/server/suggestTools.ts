// Suggest improvements' trek-dev MCP tools (learn plugin): list_suggestions, suggest_improvement and finish_suggesting,
// only for a running suggestion session (its $TREK_TERMINAL_ID). A workflow is saved (off) when suggested; the
// other drafts wait for the user's Accept.
import { pluginError, type PluginMcpTool, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SUGGESTION_LIMITS, SUGGESTION_TARGETS, type Suggestion, type SuggestionDraft } from '../shared/suggestions.ts'
import { checkSuggestionInput, type SuggestionInput } from './drafts.ts'
import type { SuggestionStore } from './suggestionStore.ts'
import type { Pass, Passes } from './passes.ts'

const TERMINAL = { type: 'string', description: 'Your session id: $TREK_TERMINAL_ID' }
const NOT_SUGGEST = 'Only a suggestion session (started by Suggest improvements) can do this'
/** The most list_suggestions returns (newest first) */
const LIST_LIMIT = 100

export function suggestTools(deps: { host: Pick<ServerPluginHost, 'session' | 'emit' | 'addWorkflow' | 'log'>; suggestions: SuggestionStore; passes: Passes }): PluginMcpTool[] {
  const { host, suggestions, passes } = deps
  /** suggest_improvement calls in flight per pass (projectId/terminalId): they hold a slot of the per-pass limit */
  const pending = new Map<string, number>()
  const suggestPass = (projectId: string, terminalId: unknown) => {
    const { sessionId } = host.session(projectId, terminalId)
    const pass = passes.byTerminal(projectId, sessionId)
    if (!pass || pass.mode !== 'suggest') throw pluginError('BAD_REQUEST', NOT_SUGGEST)
    return pass
  }
  const suggest = async (projectId: string, pass: Pass, input: SuggestionInput): Promise<Record<string, unknown>> => {
    const at = new Date().toISOString()
    const source = { worktreeId: pass.worktreeId, branch: pass.branch, at }
    let saved: Suggestion
    let extra: Record<string, unknown> = {}
    if (input.target === 'workflow') {
      const wf = await host.addWorkflow(projectId, input.draft as Record<string, unknown>)
      try {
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
      } catch (err) {
        // The workflow is in the project already: tell the session so it doesn't suggest it again
        host.log.warn(`[learn] workflow ${wf.id} was saved but its suggestion could not be recorded: ${(err as Error).message}`)
        host.emit(projectId, 'changed', { projectId })
        return { workflowId: wf.id, note: 'saved (off), but its suggestion could not be recorded' }
      }
      extra = { workflowId: wf.id, problems: wf.problems, note: 'Saved switched off on the Workflows page; the user turns it on (and fixes any problems listed).' }
    } else {
      saved = suggestions.add(projectId, { target: input.target, title: input.title, why: input.why, evidence: input.evidence, draft: input.draft as SuggestionDraft, status: 'open', source })
    }
    passes.counted(projectId, pass.terminalId, saved.id, saved.target)
    host.emit(projectId, 'changed', { projectId })
    return { id: saved.id, status: saved.status, ...extra }
  }
  return [
    {
      definition: {
        name: 'list_suggestions',
        description: `Suggestion sessions only: this project's suggestions so far (open, accepted, dismissed), newest first, at most ${LIST_LIMIT}, to avoid repeating one. Only open ones carry their why.`,
        inputSchema: { type: 'object', properties: { terminalId: TERMINAL }, required: ['terminalId'] }
      },
      call: (args, { projectId }) => {
        suggestPass(projectId, args.terminalId)
        return suggestions
          .list(projectId)
          .slice(0, LIST_LIMIT)
          .map(({ id, target, title, status, why }) => (status === 'open' ? { id, target, title, status, why } : { id, target, title, status }))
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
              description: `At most ${SUGGESTION_LIMITS.evidence}, each from a session this pass read`,
              items: {
                type: 'object',
                properties: { sessionId: { type: 'string', description: "One of this pass's sessions: a digest's file name without .md" }, title: { type: 'string' }, excerpt: { type: 'string', description: `At most ${SUGGESTION_LIMITS.excerpt} characters` } },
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
        const slot = `${projectId}/${pass.terminalId}`
        // Calls still in flight (a workflow's addWorkflow awaits) hold their slot, so parallel calls can't pass the limit
        if (pass.saved.size + (pending.get(slot) ?? 0) >= SUGGESTION_LIMITS.perPass) throw pluginError('BAD_REQUEST', `At most ${SUGGESTION_LIMITS.perPass} suggestions per pass: call finish_suggesting`)
        const input = checkSuggestionInput(args)
        const read = new Set(pass.sources.map((s) => s.sessionId))
        const stray = input.evidence.find((e) => !read.has(e.sessionId))
        if (stray) throw pluginError('BAD_REQUEST', `evidence sessionId "${stray.sessionId}" is not one of this pass's sessions (${[...read].join(', ')}): use a digest's file name without .md`)
        pending.set(slot, (pending.get(slot) ?? 0) + 1)
        try {
          return await suggest(projectId, pass, input)
        } finally {
          const n = (pending.get(slot) ?? 1) - 1
          if (n > 0) pending.set(slot, n)
          else pending.delete(slot)
        }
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
