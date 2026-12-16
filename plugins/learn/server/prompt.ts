// The Learn session's first message (learn plugin).
export interface PromptInput {
  branch: string
  worktreePath: string
  repoPath: string
  digests: readonly string[]
  skipped: readonly { title: string; reason: string }[]
}

/** The digests to read, the cut marker, the sessions left out and the branch's changes: both modes' prompts start with it */
export function digestSection(p: PromptInput): string {
  const skipped = p.skipped.length ? `\nSessions left out (no transcript to read):\n${p.skipped.map((s) => `- ${s.title}: ${s.reason}`).join('\n')}\n` : ''
  return `Read these session digests (the user's prompts, the agent's replies, one line per tool call):
${p.digests.map((d) => `- ${d}`).join('\n')}
A long digest keeps its start and its end; a line "… N characters cut …" marks where N characters of the middle were left out.
${skipped}
Also look at what the branch changed: in ${p.worktreePath}, find the default branch (git symbolic-ref refs/remotes/origin/HEAD, else main or master) and read git log --stat <default>..HEAD and the diff where it helps.`
}

export function learningPrompt(p: PromptInput): string {
  return `You are Trek's Learn session. Build this project's knowledge base from the work done on branch ${p.branch} (worktree ${p.worktreePath}, repository ${p.repoPath}).

${digestSection(p)}

Record only:
1. decisions: a choice made with a stated or clearly implied reason. Body: context, the choice, why, alternatives rejected (one short paragraph each, markdown).
2. conventions: a preference or rule the user stated or corrected the agent on ("no docker in tests", "keep specs out of git").
Skip routine steps, anything obvious from the code itself, and guesses.
Never record secrets, credentials, tokens or personal data, even when a session shows them.

For each one: first call search_knowledge (the trek-dev MCP tool) with its key words and the files it touches as paths. If an entry already covers it, call save_knowledge with that entry's id to update it; if the new choice replaces an old one, save the new one with supersedes set to the old id. Otherwise save a new entry. Give each entry short lower-case tags (areas, libraries) and the repo-relative paths it concerns. Pass your $TREK_TERMINAL_ID as terminalId to save_knowledge and finish_learning.
Each entry: a title of at most 120 characters, a markdown body of at most 4000 characters, at most 12 tags and at most 20 paths.

When done, call finish_learning once with a two-sentence summary. If there was nothing worth recording, call finish_learning saying so.`
}
