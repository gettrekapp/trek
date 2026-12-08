// Learn From (learn plugin): a Claude Code transcript as a short digest for a learning agent. The
// user's prompts and the agent's text as they were, each tool call as one "- <kind> <label>" line
// (transcript.ts's), tool output, thinking, meta lines and subagent (sidechain) lines dropped. Pure.
import { toolKind, toolLabelOf } from './transcript.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function userText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => (b as { text: string }).text.trim())
    .filter(Boolean)
    .join('\n')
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
    if (!isRecord(row) || row.isMeta === true || row.isSidechain === true || !isRecord(row.message)) continue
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
