// A session's digest for the Learn session (learn plugin): capped, keeping the start (the ask and early
// choices) and the end (what was settled), with a marker between.
export const DIGEST_MAX = 60_000

export function capDigest(text: string): string {
  if (text.length <= DIGEST_MAX) return text
  const head = Math.floor(DIGEST_MAX * 0.6)
  const tail = DIGEST_MAX - head
  const cut = text.length - head - tail
  return `${text.slice(0, head)}\n\n… ${cut} characters cut …\n\n${text.slice(text.length - tail)}`
}
