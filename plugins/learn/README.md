# Learn (built in, off by default)

Learn From in a worktree's menus (sidebar right-click, header ⋯) has an agent read that worktree's agent
sessions and record, in the project's knowledge base, the **decisions** made (context, choice, why,
alternatives rejected) and the **conventions** the user set. Agents look them up before choices.

- **Server:** `learn.start { projectId, worktreeId }` digests the sessions not learned yet (Claude
  transcripts; others are skipped) into `<data>/plugins/learn/digests/<project>/<pass>/` and starts a
  Global session "Learn: <branch>" with the learning prompt; `learn.status`, `learn.list { query?, kind?, tag? }`,
  `learn.get`, `learn.save { entry }`, `learn.delete`, `learn.forget { worktreeId }` (re-learn a worktree).
  Store: `<data>/plugins/learn/knowledge.json`. One pass per worktree; passes live in memory (a restart drops them).
  A pass's digests are removed when it ends. The Learn session runs the agent that wrote the transcripts
  when it is on and has Trek's MCP tools (else the project's Global agent if it has them, else learn.start
  fails), and may read the pass's digest folder and the worktree as extra folders (first launch only: a
  restart or resume of the Learn session loses them).
  A session is learned as a whole: work done in it after a pass is not picked up by a later pass; use
  `learn.forget` to re-learn a worktree.
- **MCP:** `search_knowledge`, `get_knowledge` (any session; free for bots); `save_knowledge`,
  `finish_learning` (the running Learn session only, by $TREK_TERMINAL_ID; never for bots). That terminalId
  check is the same trust model as `report_finding`: it keeps other agents from writing by mistake, it is
  not authentication (any session that knows the Learn session's id could pass it).
- **Client:** the menu entry (Learning… while it runs), a short notice, and Settings → Plugins → Learn
  to browse, edit and delete entries.
- **Smoke:** `npm run smoke:server-learn`.
