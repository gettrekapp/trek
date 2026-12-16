// The preview plugin's compose scanner (hosted previews P2): a compose file's services and the
// container ports each publishes, for the client's "which service is public?" prompt. A line
// scanner, not a YAML parser (Trek has none): block-style compose files as people write them. When
// it can't tell (tabs, no top-level `services:`), it answers [] and the client asks for a name.
import type { PreviewServiceInfo } from '../shared/types.ts'

const indentOf = (line: string): number => line.length - line.trimStart().length
const stripComment = (line: string): string => {
  // A # that starts a comment: at the start, or after a space, outside quotes.
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

/** The container port of one `ports:` entry: "8080:80" → 80, "127.0.0.1:9229:9229/tcp" → 9229, "3000" → 3000 */
function containerPort(entry: string): number | null {
  const s = entry.trim().replace(/^["']|["']$/g, '').replace(/\/(tcp|udp)$/, '')
  const last = s.split(':').pop() ?? ''
  const first = last.split('-')[0]
  const n = Number(first)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
}

export function composeServices(text: string): PreviewServiceInfo[] {
  if (/^\t/m.test(text)) return []
  const lines = text.split('\n').map((l) => stripComment(l.replace(/\r$/, ''))).filter((l) => l.trim() !== '')
  const start = lines.findIndex((l) => indentOf(l) === 0 && /^services:\s*$/.test(l))
  if (start < 0) return []
  const services: PreviewServiceInfo[] = []
  let serviceIndent = -1
  let current: PreviewServiceInfo | null = null
  let portsIndent = -1
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    const indent = indentOf(line)
    if (indent === 0) break
    const body = line.trim()
    if (serviceIndent < 0) serviceIndent = indent
    if (indent === serviceIndent) {
      const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*):/.exec(body)
      current = m ? { name: m[1], ports: [] } : null
      if (current) services.push(current)
      portsIndent = -1
      continue
    }
    if (!current) continue
    if (portsIndent >= 0 && indent <= portsIndent) portsIndent = -1
    const portsLine = /^ports:\s*(.*)$/.exec(body)
    if (portsLine) {
      const inline = portsLine[1].trim()
      if (inline.startsWith('[')) {
        for (const e of inline.replace(/^\[|\]$/g, '').split(',')) {
          const p = containerPort(e)
          if (p !== null) current.ports.push(p)
        }
      } else portsIndent = indent
      continue
    }
    if (portsIndent >= 0 && indent > portsIndent) {
      const short = /^-\s+(?!target:)(.+)$/.exec(body)
      const target = /^(?:-\s+)?target:\s*(\d+)/.exec(body)
      const p = target ? containerPort(target[1]) : short ? containerPort(short[1]) : null
      if (p !== null) current.ports.push(p)
    }
  }
  return services
}
