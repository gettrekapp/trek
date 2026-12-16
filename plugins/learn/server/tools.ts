// The learn plugin's trek-dev MCP tools: search_knowledge and get_knowledge for any session;
// save_knowledge and finish_learning only for a running Learn session (its $TREK_TERMINAL_ID).
import { pluginError, type PluginMcpTool, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { KNOWLEDGE_KINDS, type KnowledgeKind } from '../shared/types.ts'
import { searchKnowledge } from '../shared/search.ts'
import type { EntryInput, KnowledgeStore } from './store.ts'
import type { Passes } from './passes.ts'

export const LEARN_MCP_INSTRUCTIONS =
  "This project keeps a knowledge base of past decisions (and why) and the user's conventions: before a design or implementation choice, call search_knowledge with key words and the files you are changing as paths, follow the conventions it returns, and get_knowledge for an entry's full text."

const TERMINAL = { type: 'string', description: 'Your session id: $TREK_TERMINAL_ID' }
const NOT_LEARN = 'Only a Learn session (started by Learn From) can write to the knowledge base'

export function learnTools(deps: { host: Pick<ServerPluginHost, 'session' | 'emit'>; store: KnowledgeStore; passes: Passes }): PluginMcpTool[] {
  const { store, passes } = deps
  const learnPass = (projectId: string, terminalId: unknown) => {
    const { sessionId } = deps.host.session(projectId, terminalId)
    const pass = passes.byTerminal(projectId, sessionId)
    if (!pass || pass.mode !== 'learn') throw pluginError('BAD_REQUEST', NOT_LEARN)
    return pass
  }
  return [
    {
      definition: {
        name: 'search_knowledge',
        description: "Search this project's knowledge base of past decisions (with their reasons) and conventions. Ranked by title, tags, paths and text. Returns ids, titles and snippets; get_knowledge has the full entry.",
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Key words; may be empty when paths is given (then it lists the entries about those paths)' },
            kind: { type: 'string', enum: [...KNOWLEDGE_KINDS], description: 'Only decisions (choices made, with why) or only conventions (rules the user set); both when left out' },
            paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative files or folders you are working on; entries about them rank higher' },
            includeSuperseded: { type: 'boolean', description: 'Also return entries a newer one replaced (default false)' },
            limit: { type: 'number', description: '1-50, default 10' }
          },
          required: ['query']
        }
      },
      call: (args, { projectId }) => {
        if (typeof args.query !== 'string') throw pluginError('BAD_REQUEST', 'query must be a string')
        if (args.kind !== undefined && !KNOWLEDGE_KINDS.includes(args.kind as KnowledgeKind)) throw pluginError('BAD_REQUEST', 'kind must be "decision" or "convention"')
        const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : undefined
        return searchKnowledge(store.list(projectId), {
          query: args.query,
          kind: args.kind as KnowledgeKind | undefined,
          paths,
          includeSuperseded: args.includeSuperseded === true,
          limit: typeof args.limit === 'number' ? args.limit : undefined
        })
      }
    },
    {
      definition: {
        name: 'get_knowledge',
        description: 'One knowledge entry in full: kind, title, body (context, choice, why, alternatives), tags, paths, sources and, when superseded, the entry that replaced it.',
        inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'An id from search_knowledge' } }, required: ['id'] }
      },
      call: (args, { projectId }) => {
        const entry = typeof args.id === 'string' ? store.get(projectId, args.id) : undefined
        if (!entry) throw pluginError('NOT_FOUND', `No knowledge entry "${String(args.id)}"`)
        const by = entry.supersededBy ? store.get(projectId, entry.supersededBy) : undefined
        return by ? { ...entry, supersededByTitle: by.title } : entry
      }
    },
    {
      definition: {
        name: 'save_knowledge',
        description: 'Learn sessions only: add a decision or convention, update one (id), or replace one (supersedes). Search first to avoid duplicates.',
        inputSchema: {
          type: 'object',
          properties: {
            terminalId: TERMINAL,
            id: { type: 'string', description: 'An existing entry to update' },
            supersedes: { type: 'string', description: 'An existing entry this one replaces' },
            kind: { type: 'string', enum: [...KNOWLEDGE_KINDS], description: 'decision: a choice made and why; convention: a rule the user set' },
            title: { type: 'string', description: 'A short summary, at most 120 characters' },
            body: { type: 'string', description: 'Markdown, at most 4000 characters: context, choice, why, alternatives rejected' },
            tags: { type: 'array', items: { type: 'string' }, description: 'At most 12 short lower-case words for the area or library (db, auth, react)' },
            paths: { type: 'array', items: { type: 'string' }, description: 'At most 20 repo-relative files or folders it is about' }
          },
          required: ['terminalId', 'kind', 'title', 'body']
        }
      },
      call: (args, { projectId }) => {
        const pass = learnPass(projectId, args.terminalId)
        // An entry's status is the user's (Settings) or follows from supersedes; never the Learn session's
        const { terminalId: _t, status: _s, ...entry } = args
        // store.save checks and normalises the fields itself
        const result = store.save(projectId, entry as unknown as EntryInput, pass.sources)
        passes.counted(projectId, pass.terminalId, result.id, entry.kind as KnowledgeKind)
        deps.host.emit(projectId, 'changed', { projectId })
        return result
      }
    },
    {
      definition: {
        name: 'finish_learning',
        description: 'Learn sessions only: call once when done; marks the sessions read as learned.',
        inputSchema: { type: 'object', properties: { terminalId: TERMINAL, summary: { type: 'string' } }, required: ['terminalId', 'summary'] }
      },
      call: (args, { projectId }) => {
        const pass = learnPass(projectId, args.terminalId)
        const { counts, sessions } = passes.finish(projectId, pass.terminalId, typeof args.summary === 'string' ? args.summary : '')
        return { decisions: counts.decision ?? 0, conventions: counts.convention ?? 0, sessions }
      }
    }
  ]
}
