// Learn From (learn plugin): a Claude Code transcript as a short digest for a learning agent. The
// user's prompts and the agent's text as they were, each tool call as one "- <kind> <label>" line
// (transcript.ts's), tool output, thinking, meta lines, compact summaries, transcript-only rows,
// subagent (sidechain) lines, slash-command wrappers and interruptions dropped. Pure.
import { toolKind, toolLabelOf } from './transcript.ts'

/** Claude Code's wrappers around a slash command and its local output: a text of only these says nothing */
const COMMAND_WRAPPER = /<(command-name|command-message|command-args|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g
/** A (trimmed, non-empty) user text that is not the user's words */
const noise = (t: string): boolean => t.startsWith('[Request interrupted by user') || t.replace(COMMAND_WRAPPER, '').trim() === ''

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function userText(content: unknown): string {
  const texts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.filter((b) => isRecord(b) && b.type === 'text' && typeof b.text === 'string').map((b) => (b as { text: string }).text)
      : []
  return texts.map((t) => t.trim()).filter((t) => t && !noise(t)).join('\n')
}

function agentLines(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const b of content) {
    if (!isRecord(b)) continue
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push(b.text.trim())
    else if (b.type === 'tool_use' && typeof b.name === 'string') {
      const input = isRecord(b.input) ? b.input : {}
      const label = toolLabelOf(b.name, input)
      out.push(label ? `- ${toolKind(b.name)} ${label}` : `- ${toolKind(b.name)}`)
    }
  }
  return out
}

export function claudeDigest(text: string): string {
  const blocks: { who: 'User' | 'Agent'; lines: string[] }[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    let row: unknown
    try {
      row = JSON.parse(raw)
    } catch {
      continue
    }
    if (!isRecord(row) || row.isMeta === true || row.isSidechain === true || row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true || !isRecord(row.message)) continue
    let who: 'User' | 'Agent'
    let lines: string[]
    if (row.type === 'user') {
      const t = userText(row.message.content)
      who = 'User'
      lines = t ? [t] : []
    } else if (row.type === 'assistant') {
      who = 'Agent'
      lines = agentLines(row.message.content)
    } else continue
    if (lines.length === 0) continue
    const last = blocks[blocks.length - 1]
    if (last && last.who === who) last.lines.push(...lines)
    else blocks.push({ who, lines })
  }
  return blocks.map((b) => `## ${b.who}\n${b.lines.join('\n')}`).join('\n\n')
}
