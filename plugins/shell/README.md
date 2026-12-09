# Terminals (built-in plugin `shell`)

Plain shell terminals on the Trek server, as tabs beside a worktree's agent sessions (in the worktree's folder) and
in the Global panel (in the project's first repository). Off by default: turn it on per project in Settings →
Plugins → Terminals.

- **Where:** **Terminal** in a worktree's `+ ▾` menu and in the Global panel's `▾` opens one. Its tab (`>_`) sits
  after the row's session tabs: click shows it, double-click renames it, × (or ⌘W while it is shown) closes it, and
  ⌘{ / ⌘} step through it with the sessions.
- **Shell:** the server user's `$SHELL` as an interactive login shell (`-il`, else `/bin/sh`); on Windows `pwsh`
  found on `PATH`, else Windows PowerShell. Settings → Terminals → Shell for this project (`shellPath`) overrides it
  with a path; a new shell uses the change, open ones keep theirs.
- **Not for agents:** a terminal is no session's. No MCP tool, workflow step, project bot, history entry or campsite
  hiker sees it, and its environment carries no `TREK_*` variable.
- **Restart:** a server restart, unloading the worktree or turning the plugin off ends the shell and keeps the tab;
  showing the tab again starts a fresh shell in the same folder, and the old output is gone. Showing it never loads
  an unloaded worktree (that would resume its agent sessions): the tab says **Worktree unloaded** with **Start**,
  which loads it. A shell that exits offers Restart and Close. Removing the worktree removes its terminals (a deleted
  project's, or a worktree's removed while the plugin was off, go at the next list or open).
- **Limits:** shells count toward the server's running sessions and its `maxSessions`, and run on the home server
  only (not in a worktree hosted on a worker server).
- **Phone:** not shown on the phone or tablet yet.
- **Known limit:** a second window on the project that stayed subscribed while the plugin was turned off and on may
  show stale tabs until its next reload.

Wire: `shell.list | open | start | close | rename { projectId, … }` (`start` with `auto: true` never loads an unloaded
worktree: it answers the terminal still `stopped` with `reason: 'unloaded'`) (`BAD_REQUEST` while the plugin is off for the
project); `shell.changed { projectId }`. A client attaches to a terminal's `ptyId` with `pty.attach`. Data: the
terminal records in the plugin's `terminals.json`; their ptys live in core's terminal host and never outlive the
server.
