// The decision-provider contract (Workflows W2a): what a plugin that answers a Decide step's typed
// question is sent and returns. The typesafe plugin's Jev is the one built in. Type-only.

/** One question as TypeSafe's systemone API takes it (`noul` is its yes/no) */
export interface JevQuestion {
  type: 'choice' | 'noul' | 'score'
  instructions: string
  /** choice: option key → description (or null); score: level descriptions, lowest first; noul: { true, false } meanings */
  criteria?: Record<string, string | null> | string[]
}

/** One answer as the systemone API returns it (fields by question type) */
export interface JevAnswerRaw {
  /** choice: the top option */
  choice?: string
  /** noul: the probability of yes (0–1) */
  noul?: number
  /** score: the probability-weighted level index (may be fractional) */
  score?: number
  confidence?: number | null
  /** choice: by option key; score: by level index ("0", "1", …) */
  probabilities?: Record<string, number>
}

/** What a Decide step asks a decision provider: the state and one question */
export interface DecisionRequest {
  state: Record<string, unknown>
  question: JevQuestion
}

/** The provider's answer, as its API gave it, and the tokens it used */
export interface DecisionReply {
  answer: JevAnswerRaw
  usage: { inputTokens: number; outputTokens: number }
}

/** A plugin that answers Decide steps (the typesafe plugin's Jev); its id is the plugin's */
export interface DecisionProvider {
  id: string
  /** It can answer now (a key is set); false when the key can't be read */
  available(): boolean
  /** Asks once (with its own retries); rejects with a message for the step's error, or when `signal` aborts */
  ask(req: DecisionRequest, signal?: AbortSignal): Promise<DecisionReply>
}
