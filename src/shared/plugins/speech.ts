// Spoken text's limit and shape (Workflows W6a): pure, no Node imports, so a plugin's client half
// (the voice plugin's shared types) can import it without pulling in the server contract's modules.

/** The longest text a Speaker says (one to three short sentences); the voice plugin's speak_summary limit, in UTF-16 units (`.length`) */
export const MAX_SPOKEN_CHARS = 400

/**
 * Text to say: whitespace collapsed to single spaces, trimmed, and cut so its `.length` is at most
 * MAX_SPOKEN_CHARS without splitting a surrogate pair (the limit requireSpokenText checks). '' when blank.
 */
export function spokenText(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length <= MAX_SPOKEN_CHARS) return text
  let out = ''
  for (const ch of text) {
    if (out.length + ch.length > MAX_SPOKEN_CHARS) break
    out += ch
  }
  return out.trim()
}
