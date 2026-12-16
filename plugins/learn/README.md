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
- **Suggest improvements** (worktree menu, next to Learn From): the same kind of pass, but the agent reads the
  worktree's sessions for repeated work and suggests new **quick buttons**, **workflows**, **automations**,
  **session types** and **tasks**, each with why and evidence (session excerpts). `learn.suggest { projectId,
  worktreeId }` starts it (Global session "Suggest: <branch>"; one pass per worktree per mode);
  `learn.suggestions { status?, target? }`, `learn.updateSuggestion`, `learn.acceptSuggestion`,
  `learn.dismissSuggestion`, `learn.restoreSuggestion` serve the Settings tab. Nothing is added by the agent
  except workflows, which are saved **off** on the Workflows page (the user turns them on). Accepting the
  rest adds them through narrow host methods; automations are added **off**. Earlier suggestions (open,
  accepted, dismissed) are shown to later passes so a dismissed one is not suggested again.
  Store: `<data>/plugins/learn/suggestions.json`.
- **MCP:** `search_knowledge`, `get_knowledge` (any session; free for bots); `save_knowledge`,
  `finish_learning` (the running Learn session only, by $TREK_TERMINAL_ID; never for bots). That terminalId
  check is the same trust model as `report_finding`: it keeps other agents from writing by mistake, it is
  not authentication (any session that knows the Learn session's id could pass it).
  `list_suggestions`, `suggest_improvement`, `finish_suggesting` are the same for the running Suggest session
  only (by $TREK_TERMINAL_ID; never for bots).
- **Client:** the menu entry (Learning… while it runs), a short notice, and Settings → Plugins → Learn
  to browse, edit and delete entries. The menu also has Suggest improvements (Suggesting… while it runs), and
  a notice with Review when it ends. Settings → Plugins → Learn has a Knowledge tab and a **Suggestions** tab:
  filter by status and kind, open one to read why and its evidence, **Edit** the draft, **Accept** (adds it to
  the project), **Dismiss**, and **Restore** a dismissed one.
- **Smoke:** `npm run smoke:server-learn`.
