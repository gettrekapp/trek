# iOS Simulator (built-in plugin `sim`)

The server drives the Mac's iOS simulators through the Swift helper `trek-sim` and streams a device's screen to
clients over `/sim/stream`. macOS only, and it needs Xcode 27 or later (CoreSimulator 1155.4 or later); any other
server lists the plugin as not available and has no `sim.*` methods. S1a is the server half: no client UI yet, and
no input, screenshots or MCP tools.

## Wire

Methods take `{projectId, worktreeId}` unless noted. A worktree uses its repository's project device (see Settings).

| Method | Result | Errors |
|---|---|---|
| `sim.status` | `{available, problem?, xcodeVersion?, helperVersion?}` | none (a helper that can't run says why in `problem`) |
| `sim.devices` | `{devices: [{udid, name, state, runtime, deviceType}]}` (`state`: `shutdown`, `booting`, `booted`, `shuttingDown`, `unknown`) | `TOOL_ERROR` |
| `sim.worktreeDevice` | `{udid, device}`, both `null` when no device is chosen or the chosen one is gone | `TOOL_ERROR` |
| `sim.boot` | `{}` once booted | `NOT_FOUND` (no device), `CONFLICT` (bad state), `TOOL_ERROR` |
| `sim.shutdown` | `{}` | as `sim.boot` |

`TOOL_ERROR` carries `details.reason`: `unavailable` (no usable helper: wrong Xcode, not installed, gave up after
repeated crashes), `timeout`, or `failed`. `NOT_FOUND` carries `reason: 'no-device'` and `CONFLICT` `reason: 'bad-state'`.

There is no `sim.setProjectDevice`: a client writes the setting with core's
`repo.setPluginSettings {projectId, repoId, pluginId: 'sim', values: {projectDevice}}`.

Event `sim.device {udid, state}`: a simulator changed state (anywhere: Xcode, `simctl` or Trek). Sent to every
project where the plugin is on.

## Stream

`/sim/stream?projectId=…&worktreeId=…` on the server's port (and the phone listener). The first client frame must be
a text `hello` within 5 s, with the main socket's rules (token, `Authorization` header, or the web sign-in cookie;
no pairing codes, and the Local server's token is refused on the phone listener). The server then sends:

- text `{"type":"format","codec":"avc1.…","width":W,"height":H,"udid":…}`; again only when the codec changes;
- binary messages, one per access unit: `u32be flags` (bit 0 = keyframe) · `u64be timestampMicros` · H.264 Annex-B AU.

Each viewer starts at a keyframe. A viewer more than 512 KiB behind skips to the next keyframe (one is requested
once it has drained). In S1a the stream is fixed at 0.5 scale and 30 fps. Heartbeat is the main socket's.

| Close code | Meaning |
|---|---|
| `4003` | unauthorized |
| `4004` | no device chosen or it is gone, not booted, the stream ended, or trek-sim restarted |
| `4005` | the plugin is off for the project, or trek-sim is unavailable or stopped |
| `1001` | the server is shutting down |
| `1011` | a handler error |

## Settings

`projectDevice` (a simulator's UDID), per repository, in the plugin's repository settings.

## Helper

`native/trek-sim` is a SwiftPM package (`npm run sim:build`, binary `native/trek-sim/.build/release/trek-sim`). The
server finds it in this order: `TREK_SIM_PATH` (an absolute path; a relative one is refused), `bin/trek-sim` next to
the server's install (S1b packages it there), the dev build above, then `trek-sim` on PATH. `TREK_SIM_DEBUG=1` makes
it log CoreSimulator detail to stderr. One helper runs per server, started on first use and restarted with back-off
when it crashes. It talks length-prefixed JSON and video frames on stdio. It links a vendored copy of Facebook's idb
(commit 6109eb239979a5ff2550f86502307d0afb5c6889, MIT; `native/trek-sim/vendor/idb`).

`npm run sim:smoke` boots a throwaway simulator with the real helper, streams for 3 s and deletes it (macOS, Xcode 27;
not part of `npm test`).

## Code

`manifest.ts`; `shared/` (helper frame and stream chunk encoding); `server/` (`helper.ts` the process and its
requests, `devices.ts` the device list and worktree lookup, `handlers.ts` the `sim.*` methods, `streams.ts` the
`/sim/stream` fan-out, `helperPath.ts`, `index.ts`).
