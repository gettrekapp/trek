# Trek

[![Latest release](https://img.shields.io/github/v/release/gettrekapp/trek)](https://github.com/gettrekapp/trek/releases/latest)
[![CI](https://github.com/gettrekapp/trek/actions/workflows/ci.yml/badge.svg)](https://github.com/gettrekapp/trek/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Run a team of coding agents across your git worktrees, on your machine or a server
you own, and keep them running when you close the laptop.**

Trek gives each branch its own worktree and runs real agent CLIs in it, side by side:
Claude Code, Codex, Gemini, Grok, or a local model through Ollama or LM Studio. It uses the
CLIs and sign-ins you already have, so there's no extra account and no API key in between.

<img width="1200" alt="Trek running agents side by side in worktrees, reviewing a diff, answering an agent from the phone, and the supported agents: Claude Code, Codex, Gemini, Grok, Ollama and LM Studio" src="docs/trek-demo.gif" />

## Why Trek

- **Sessions outlive the window.** Every project lives on a server: the one built into the
  app, or `trek-server` on another Mac, Linux or Windows machine (a desktop, a VPS, a box
  reached over Tailscale). Close the window or the laptop and the agents keep working. Every
  window open on that project sees the same thing live.
- **Agents that drive agents.** Each session gets the `trek-dev` MCP tools, so one agent
  can create worktrees, start sessions in them, send prompts, wait for them to finish,
  read their output and tag the branches. The tools only reach that one project.
- **Worktrees as the unit of work.** One sidebar lists every worktree of every repository in
  a project, with a session status dot, ahead/behind/dirty state, workflow tags, notes,
  Linear tickets and pull request links. You can check out a worktree straight from a PR.
- **Pull requests and review.** The server can follow a PR's checks, reviews and merge
  state for you. You can leave line comments on a worktree's changes for the agent to
  pick up, then promote a finished branch into your main checkout.
- **Workflows and automations.** Build no-code workflows on a node canvas (start agents,
  wait for a decision, promote a branch) and run prompts or workflows on a schedule.
- **Knows when you're needed.** An agent that stops to ask you something flags its
  worktree, and you can see at a glance which sessions have finished or stopped.
- **Away from the desk.** A phone companion app and a browser client let you check on
  agents and answer their questions from anywhere.

## Install

Download the desktop app from the [latest release](https://github.com/gettrekapp/trek/releases/latest):

| Platform | File | Notes |
| --- | --- | --- |
| macOS (Apple silicon) | `Trek-<version>-arm64.dmg` | Signed and notarized |
| Linux (x64, arm64) | `Trek-<version>-linux-<arch>.deb` | Ubuntu 22.04+ or Debian 12+. See [docs/LINUX.md](docs/LINUX.md) |
| Windows 10 (1809+) / 11 (x64) | `Trek-<version>-win-x64.exe` | Per-user installer, no admin rights needed. Not code-signed yet, so SmartScreen asks once. See [docs/WINDOWS.md](docs/WINDOWS.md) |

Then install and sign in to the agent CLIs you want to use (`claude`, `codex`, `gemini`,
`grok`).

**Optional: a remote server.** The same release has `trek-server` tarballs for macOS and
Linux (x64 and arm64) and a zip for Windows (x64). Unpack one on the machine you want the
agents to run on and start `bin/trek-server` with Node.js 22 or later. Sign in to the agent
CLIs there as the user the server runs as. See [server/README.md](server/README.md).

Trek checks for updates itself and installs them only when you click **Download** and then
**Restart to Update**. On Linux it tells you about a new release and you install the `.deb`
yourself.

## Quick start

1. Open Trek and choose **New Project…** (⌘N). Pick **Local** to work on this machine and
   select a git repository.
2. Click **+** on the repository's section to create a worktree for a new branch, or to check
   one out from a pull request.
3. Press ⌘T in the worktree to start an agent session. Use the **▾** beside **+** to choose
   another agent.
4. Press ⌘J to open the **Global** panel, a project-wide session that can drive the other
   sessions with the `trek-dev` MCP tools.
5. Close the window whenever you like. The sessions keep running, and reopening the
   project picks up where they are.

> **Tip:** for the most reliable "needs you" signal from Claude Code, turn on its terminal
> bell: `claude config set --global preferredNotifChannel terminal_bell`.

## Documentation

| Guide | What's in it |
| --- | --- |
| [User guide](docs/USER-GUIDE.md) | Concepts, the sidebar and sessions, status badges, servers, the Local server, updates, importing a `.trekproj`, themes |
| [trek-server](server/README.md) | Installing, configuring, exposing and updating a remote server |
| [Phone companion](docs/PHONE.md) | The iOS and Android app: pairing, review, workflows, push |
| [Linux](docs/LINUX.md) / [Windows](docs/WINDOWS.md) | Platform-specific install notes |
| [Protocol](PROTOCOL.md) | The client–server wire protocol and the `trek-dev` MCP tools |
| [Project bot sandbox](docs/BOT-SANDBOX.md) | How the (currently dormant) project bot is sandboxed, and its known gaps |
| [Development](docs/DEVELOPMENT.md) | Building, testing and the end-to-end smokes |
| [Releasing](docs/RELEASING.md) | Cutting a release and the signing setup |

## Status

Trek is early and moving fast. The desktop app runs on macOS (Apple silicon), Linux (x64 and
arm64) and Windows (x64). Environments, dev stacks and the project bot are not on Windows yet.
The phone companion (`apps/mobile`, iOS and Android) isn't in the stores yet.

Issues and feedback are welcome: [open an issue](https://github.com/gettrekapp/trek/issues).

## Development

```bash
npm install       # also installs server/ and relay/
npm run rebuild   # rebuild node-pty against Electron's Node headers
npm run dev       # launch in dev mode with HMR
npm test          # unit tests
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the build, the dev Local server profile,
the end-to-end smokes and CI.

## License

Trek is [MIT licensed](LICENSE).
