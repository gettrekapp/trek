// The token check of a socket's hello (the main socket and plugin streams): the pairing outcome's token, else the
// frame's, else the Authorization header's, else a live web sign-in's token. The local token never signs in
// through the phone listener.
import type { TokenEntry } from './tokens.ts'

export interface HelloAuthInput {
  /** The token a phone pairing just minted (main socket only) */
  pairedToken?: string
  frameToken?: string
  headerToken?: string
  /** The browser's web sign-in, from its session cookie */
  webSession?: { key: string; tokenHash: string }
  viaPhoneListener: boolean
}

export interface HelloAuthDeps {
  matchToken(token: string): TokenEntry | undefined
  /** The web sign-in is still live */
  webSessionLive(key: string): boolean
  tokenByHash(hash: string): TokenEntry | undefined
  localTokenName: string
}

/** `token`: the token that signed in (undefined for a web sign-in) */
export type HelloAuthResult = { ok: true; entry: TokenEntry; token: string | undefined } | { ok: false; localTokenOnPhoneListener: boolean }

export function authenticateHello(input: HelloAuthInput, deps: HelloAuthDeps): HelloAuthResult {
  // An empty frame token falls back to the Authorization header, then to the web sign-in: its session must still be
  // live and its token still listed.
  const token = input.pairedToken || input.frameToken || input.headerToken
  const entry = token
    ? deps.matchToken(token)
    : input.webSession && deps.webSessionLive(input.webSession.key)
      ? deps.tokenByHash(input.webSession.tokenHash)
      : undefined
  // The app's own token never signs in through the phone listener: a local.json that leaked is of no use from the
  // tailnet.
  const localTokenOnPhoneListener = entry !== undefined && input.viaPhoneListener && entry.name === deps.localTokenName
  if (!entry || localTokenOnPhoneListener) return { ok: false, localTokenOnPhoneListener }
  return { ok: true, entry, token }
}
