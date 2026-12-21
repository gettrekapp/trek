# Project bot sandbox

**The project bot is dormant until phase 5**, when it moves onto trek-server: it ran in
project file windows, which are gone, so no window offers it now. Its code stays in the
tree (`src/host/bot/`, compiled and tested; its Electron wiring, `src/main/bot.ts`,
`src/renderer/src/bot.ts` and `BotPanel.tsx`, is excluded from the build), and what
follows describes it as it was, and as phase 5 brings it back.

Every project bot turn runs in an OS sandbox (`sandbox-exec` on macOS, `bwrap` on
Linux) that hides Trek's user-data directory from the bot's own processes. Each bot
start first proves the sandbox works by trying to read a canary file. If the read
succeeds, or no sandbox is available, the bot won't run. A bot folder or repository
inside the user-data directory is refused too.

Trek's MCP server enforces the bot's policy on every tool call. These thirty-four tools
run or delete something outside the sandbox, so they always ask for your approval,
whatever `POLICY.json` says: `start_session`, `restart_session`, `send_prompt`, `send_keys`, `start_stack`,
`create_worktree`, `load_worktree`, `remove_worktree`, `save_session_type`,
`delete_session_type`, `save_automation`, `delete_automation`, `run_automation`,
`run_workflow`, `cancel_workflow_run`, `answer_workflow_decision`, `save_workflow`, `delete_workflow` (an agent's new workflow is saved off: the user turns it on),
`pause_workflow_run`, `resume_workflow_run`, `complete_workflow_step`, `fail_workflow_step`, `retry_workflow_step`,
`rerun_workflow_from_step`, and the
iOS Simulator tools that act on a device: `sim_boot`, `sim_shutdown`, `sim_use_own_device`,
`sim_tap`, `sim_swipe`, `sim_type`, `sim_press`, `sim_open_url`, `sim_install_app`,
`sim_launch_app`. The ones that only look (`sim_device`, `sim_screenshot`,
`sim_describe_ui`, `sim_logs`) are free, as are the ones that only read workflows (`get_workflow`, `describe_workflow_steps`). `report_finding` is never allowed, even with your
approval: only the agents a workflow starts report findings.

**What it doesn't do yet:** it does not stop a determined, prompt-injected bot from
getting code run outside the sandbox. The main ways:

- **Files that run later.** The bot can write files outside the user-data directory
  that unsandboxed programs run later: git config, fsmonitor and hooks (Trek's own
  `git status` runs them), shell rc files, `~/.claude` settings hooks, the project
  file, `stack.sh`, LaunchAgents.
- **Local services.** It can drive unsandboxed local services (Docker, tmux, D-Bus or
  `systemd-run` on Linux, local dev servers), and Apple Events (`osascript`), gated
  only by macOS's Automation consent. The network isn't restricted.
- **Delegation.** `enqueue_prompt` is free and reaches unsandboxed sessions; approved
  `start_session`, `send_prompt` and `send_keys` run unsandboxed sessions.
- **macOS process info.** The bot can read the environment and arguments of any of
  your non-system processes, including `environments.json` values passed to
  `docker compose`. Trek keeps its own tokens out.

Smaller gaps: disk mounts over a parent of the user-data directory (macOS), the bot's
own per-turn token in its environment, a local trek-server's data folder, earlier
copies (hard links, backups, snapshots), Codex older than 0.148 (no Trek tools),
the probe running only at start, and `bwrap` found through PATH. Windows is
unsupported: the bot doesn't run there. A write allow-list, which closes the
"files that run later" gap, is the planned follow-up.
