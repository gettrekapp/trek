// A new session type's checks (save_session_type's create; plugins' addSessionType): a name (a title, not taken,
// case ignored), its texts' length, and the project's limit. Pure.
import type { SessionType } from '../../../src/shared/types.ts'
import { codedError } from '../errors.ts'
import { checkTitle, MAX_QUEUE_ENTRY, MAX_SESSION_TYPES } from './limits.ts'

const bad = (message: string): Error => codedError('BAD_REQUEST', message)

export function newSessionType(
  types: readonly SessionType[],
  p: { name: string; systemPrompt?: string; initialMessage?: string; llm?: SessionType['llm'] },
  id: string
): SessionType {
  // Plain-JS callers (plugins) may pass anything: a wrong type is a BAD_REQUEST, not a TypeError
  if (typeof p.name !== 'string') throw bad('name must be a string')
  for (const [field, value] of [['systemPrompt', p.systemPrompt], ['initialMessage', p.initialMessage]] as const) {
    if (value !== undefined && typeof value !== 'string') throw bad(`${field} must be a string`)
  }
  const name = p.name.trim()
  if (!name) throw bad('name is required to create a session type')
  checkTitle(name, 'name')
  for (const [field, value] of [['systemPrompt', p.systemPrompt], ['initialMessage', p.initialMessage]] as const) {
    if (value !== undefined && value.length > MAX_QUEUE_ENTRY) throw bad(`${field} must be at most ${MAX_QUEUE_ENTRY} characters`)
  }
  if (types.some((t) => typeof t?.name === 'string' && t.name.trim().toLowerCase() === name.toLowerCase())) throw bad(`Another session type is already named "${name}"`)
  if (types.length >= MAX_SESSION_TYPES) throw bad(`A project holds at most ${MAX_SESSION_TYPES} session types`)
  return {
    id,
    name,
    systemPrompt: p.systemPrompt ?? '',
    ...(p.initialMessage !== undefined ? { initialMessage: p.initialMessage } : {}),
    ...(p.llm ? { llm: p.llm } : {})
  }
}
