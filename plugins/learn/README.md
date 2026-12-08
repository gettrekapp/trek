# Learn (built in, off by default)

Learn From in a worktree's menus (sidebar right-click, header ⋯) has an agent read that worktree's agent
sessions and record, in the project's knowledge base, the **decisions** made (context, choice, why,
alternatives rejected) and the **conventions** the user set. Agents look them up before choices.

- **Server:** `learn.start { projectId, worktreeId }` digests the sessions not learned yet (Claude
  transcripts; others are skipped) into `<data>/plugins/learn/digests/<project>/<pass>/` and starts a
  Global session "Learn: <branch>" with the learning prompt; `learn.status`, `learn.list { query?, kind?, tag? }`,
  `learn.get`, `learn.save { entry }`, `learn.delete`, `learn.forget { worktreeId }` (re-learn a worktree).
  Store: `<data>/plugins/learn/knowledge.json`. One pass per worktree; passes live in memory (a restart drops them).
  A pass's digests are removed when it ends.
- **MCP:** `search_knowledge`, `get_knowledge` (any session; free for bots); `save_knowledge`,
  `finish_learning` (the running Learn session only, by $TREK_TERMINAL_ID; never for bots).
- **Client:** the menu entry (Learning… while it runs), a short notice, and Settings → Plugins → Learn
  to browse, edit and delete entries.
- **Smoke:** `npm run smoke:server-learn`.
