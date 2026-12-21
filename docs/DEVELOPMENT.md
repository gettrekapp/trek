# Developing Trek

```bash
npm install       # also installs server/ and relay/ (postinstall; `npm ci` there under a root `npm ci`)
npm run rebuild   # rebuild node-pty against Electron's Node headers
npm run dev       # launch in dev mode with HMR
npm run build     # production build into out/
npm run typecheck
```

`npm run dev` and `npm run build` bundle the server too (`npm run build:server`
writes `out/server`), so they need `server/node_modules`; the root `postinstall`
installs it. The app runs that bundle as its Local server. Electron's HMR does not
reach it: after editing `server/src`, run `npm run build:server` and then
File → Local Server → Restart Local Server to run the new build.

`npm run build` also builds the web client (`npm run build:web`, Vite with
`vite.web.config.ts`): the renderer's v2 window code with `src/web/` as its entry, a
page-made `window.api` in place of the preload, written to `server/dist/web-client`
for `trek-server start --web`. The Electron renderer's build is unchanged.

A dev build uses its own Local server profile, `~/.config/trek-server/local-dev`
(`--local-profile dev`), never the installed Trek's `local`. To give a dev run
from another worktree its own server too, set `TREK_LOCAL_PROFILE` to another
name (1–32 of `a-z`, `0-9` and `-`, starting with a letter or digit), for example
`TREK_LOCAL_PROFILE=dev-wt2 npm run dev` for `local-dev-wt2`. An invalid name is
ignored (`dev`), and a packaged Trek ignores the variable.
`TREK_NO_LOCAL_SERVER=1` turns the Local server off altogether (the smokes set it);
only `1`, `true` or `yes` turn it off, and `0` or an empty value leaves it on.
`TREK_NO_UPDATE_CHECK=1` (the same values) turns a packaged Trek's update
checks off (the smokes set it, so they never contact GitHub).

`npm test` runs the unit tests. The end-to-end smokes build the app and drive it with
Playwright, each in its own temp user-data directory and HOME, never yours; run them
one at a time:

- `npm run smoke:v2`: server windows against a test trek-server (Open on server…,
  New Project…, sessions, settings, attention, disconnects);
- `npm run smoke:local-app`: the Local server supervisor, and New Project… on Local;
- `npm run smoke:local-window`: a Local window across two repositories: its sidebar,
  sessions, tags, notes, settings, Changes, unload and repository removal;
- `npm run smoke:local-features`: a Local window's Docker, environments, stacks,
  skills, VS Code and Reveal against stub `colima`, `docker` and `code`, the Local
  server's take-over of the environments an older Trek ran itself, and the hand-over
  of its Linear and ElevenLabs keys;
- `npm run smoke:server-env`: a remote server window's Docker, environments and
  stacks, run on the server's machine against stub `colima`, `docker` and `stack.sh`;
- `npm run smoke:server-integrations`: a remote server window's Linear, voice
  summaries, skills and the stack MCP tools, against stub Linear and ElevenLabs APIs;
- `npm run smoke:server-prwatch`: a remote server window's pull request watch, against
  a stub `gh` (every smoke gives its servers a not-signed-in stub `gh`, `scripts/smokeGh.mjs`,
  so none runs the real one);
- `npm run smoke:server-review`: a remote server window's Changes tab review: the
  source picker, line comments (one from another client, live; one outdated), an
  agent reading them with `get_review_comments`, edit and send conflicts, Send to
  session and Discard;
- `npm run smoke:server-move`: a worktree moved between two servers from a window,
  with a bare repository in a temp dir as both clones' origin: the dialog, the steps,
  the target's worktree, work and Claude session, the source's removal, its VM and
  stack torn down (stub colima and docker), and a move rolled back with `move.unreceive`;
- `npm run smoke:server-promote`: Promote to primary and Promote branch to worktree from
  a remote server's window (the work, the session and its history moved, the folders
  and rows), and an agent's `promote_to_primary` confirmed, then declined, in the window;
- `npm run smoke:server-web`: the web client: `trek-server start --web` driven from a
  bare browser window (no Trek main or preload): sign-in, the cookie, a project and its
  session's terminal, the Origin rule on sockets, sign-out, revocation and the
  sign-in limit;
- `npm run smoke:theme`: a theme plugin in a project window on Local: the example theme
  installed while the app runs, chosen in Settings → Appearance and applied, a second
  project's default look, a replaced bundle (the default look until Apply) and removal;
- `npm run smoke:server-update`: `trek-server update` and the protocol's `update.*`, without
  Electron: test builds of the server at two versions, installed as a release tarball
  installs them, against a signed release feed on 127.0.0.1: the command with and without a
  running server, the restart in place, a bad signature, a tampered tarball, a failed
  selfcheck, the launcher's rollback, an update asked for by a client with its states and
  refusals, a held lock, and a server that keeps answering while it installs (macOS and Linux);
- `npm run smoke:server-update-app`: updating a remote server from its row in **Open on
  server…**: Check for Update, the question (with the terminals open at that moment), the
  progress, "Restarting to update…" on the row and in a project window's banner, "Updated to
  X" only in the app that saw it, a server left to its own machine, and a failed update with
  Try Again;
- `npm run smoke:server-pairing`: Pair a phone… for a remote server: the QR's code (no
  token in the window), a phone (the SDK in Node) redeeming it once for its own named
  token, New code withdrawing the code (Done keeps it), and that token's revocation;
  the server listens on this machine's first non-internal IPv4 address (the smoke prints
  SKIP and passes without one);
- `npm run smoke:push`: background push (6b), without Electron: a trek-relay with a local
  APNs stub, a trek-server and the SDK playing the desktop and the phone: the grant handed
  over, a decision pushed with only its project and kind, nothing when muted or while the
  phone is connected, a session's own exit pushed, a grant revoked at the relay dropped;
- `npm run smoke:providers`: Codex and Gemini sessions on Local against fake CLIs;
- `npm run smoke:windows`: one window per project, the File menu's New Project… and
  Open on Server…, window restore and the navigation guard;
- `npm run smoke:import`: importing a `.trekproj` onto Local and a test server;
- `npm run smoke:packaged`: the Local server and app smokes on an unpackaged build of the
  installed app (macOS: `dist/mac-arm64/Trek.app`; Linux: `dist/linux-unpacked` or
  `dist/linux-arm64-unpacked`, under `xvfb-run -a` when there is no display; Windows:
  `dist/win-unpacked`, built by `npm run dist:win:dir`);
- `npm run smoke:local`, `npm run smoke:client` and `cd server && npm run smoke`: the
  server alone.

The `.trekproj` format the importer reads lives in `src/shared/types.ts` (`ProjectFile`,
`Repository`), upgraded by `src/shared/migration.ts` and split by server in
`src/shared/model/importProject.ts`. The renderer's xterm.js instances live in
`src/renderer/src/terminals.ts`; a server window's store is projected from the
server's `project:<id>` topic (`src/renderer/src/v2/`).

## CI and releases

GitHub Actions runs CI on every push and pull request (Linux: typechecks, `npm test`, the
build, the Node-only smokes and the phone app's export) and the Electron smokes nightly on
macOS, Linux and Windows (the Linux leg runs under xvfb). A `vX.Y.Z` tag builds a signed, notarized
`Trek-X.Y.Z-arm64.dmg`, the Linux `.deb` for x64 and arm64, the Windows installer
`Trek-X.Y.Z-win-x64.exe` (not code-signed yet) (installed and smoke-tested on a Windows runner), trek-server tarballs
for macOS and Linux (x64 and arm64), the trek-server Windows zip and the trek-relay bundle, and opens a draft GitHub Release. How to cut a
release, the signing secrets and how to run the Electron smokes by hand:
[docs/RELEASING.md](RELEASING.md). The phone app ships through EAS, not this workflow.
