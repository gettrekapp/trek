# iOS Simulator (built-in plugin `sim`)

The server drives the Mac's iOS simulators through the Swift helper `trek-sim` and streams a device's screen to
clients over `/sim/stream`. macOS only, and it needs Xcode 27 or later (CoreSimulator 1155.4 or later); any other
server lists the plugin as not available and has no `sim.*` methods. Apple silicon only: Xcode 27, CoreSimulator and
SimulatorKit have no x86_64 slice, so `trek-sim` is built arm64 only and ships only in the darwin-arm64 server tarball
and the (arm64) app. On an Intel Mac the plugin never starts `trek-sim`: `sim.status` says `available: false` with
"The iOS Simulator needs an Apple silicon Mac (Xcode 27 runs only on Apple silicon)", and the other `sim.*` methods
are `TOOL_ERROR` `unavailable` with that text. S1a is the server half, S1b-1 the client column
(below), S2 input (touch, keyboard, buttons, rotation; see Input), S3 a worktree's own simulator, the boot limit
and `TREK_SIM_UDID` (see Own simulators and Session env), S4 the MCP tools agents see and drive the worktree's
simulator with (see Agent tools), S5 watching it from the phone and tablet app (see Phone and tablet).

## Wire

Methods take `{projectId, worktreeId}` unless noted. A worktree uses its own simulator when it has one, else its
repository's project device (see Own simulators and Settings).

| Method | Result | Errors |
|---|---|---|
| `sim.status` (`{}`) | `{available, problem?, xcodeVersion?, helperVersion?}` | none (a helper that can't run says why in `problem`) |
| `sim.devices` (`{}`) | `{devices: [{udid, name, state, runtime, deviceType, owned?}]}` (`state`: `shutdown`, `booting`, `booted`, `shuttingDown`, `unknown`; `owned: true` on a worktree's own simulator) | `TOOL_ERROR` |
| `sim.worktreeDevice` | `{udid, device, own, sharedWith, ownProblem?}` (below); `udid` and `device` both `null` when the worktree has neither an own simulator nor a chosen device, or it is gone | `BAD_REQUEST`, `NOT_FOUND`, `TOOL_ERROR` |
| `sim.setOwn` (`{projectId, worktreeId, own}`) | as `sim.worktreeDevice`, after the change | `BAD_REQUEST` (`own` not a boolean), `CONFLICT` `no-branch` or `busy`, `NOT_FOUND` `no-device`, `TOOL_ERROR` |
| `sim.boot` | `{}` once booted | `BAD_REQUEST`, `NOT_FOUND`, `CONFLICT` (bad state), `TOOL_ERROR` |
| `sim.shutdown` | `{}` | as `sim.boot` |
| `sim.bootLimit` (`{}`) | `{limit}` | none |
| `sim.setBootLimit` (`{limit}`) | `{limit}` | `BAD_REQUEST` unless a whole number from 1 to 10 |

`BAD_REQUEST` is a malformed project or worktree id; `NOT_FOUND` without a reason an unknown project or worktree.
For `sim.boot` and `sim.shutdown`, `NOT_FOUND` with `details.reason: 'no-device'` means the worktree exists but has
neither an own simulator nor a chosen device, or the chosen one is gone. `CONFLICT` carries `reason: 'bad-state'`. `TOOL_ERROR` carries `details.reason`:
`off` (the plugin is off for the project), `unavailable` (no usable helper: wrong Xcode, not installed, gave up after
repeated crashes), `timeout`, or `failed`. A helper that couldn't start or whose hello said it can't run is tried
again on a call 30 s later (after Xcode is installed or trek-sim built); one that gave up after crashes is not.
`sim.boot` waits up to 180 s (a cold boot; trek-sim caps it at 170 s). Booting an own simulator first applies the
boot limit (see Own simulators).

`sim.worktreeDevice`'s fields: `own` says the device is the worktree's own simulator. `sharedWith` counts the
repository's other present worktrees on the project device (a worktree whose own simulator is gone counts as
sharing); 0 when this worktree is on its own one or has no device. `ownProblem` says why Own can't be turned on:
"Own simulators need a branch" (a detached worktree), else "Choose the repository's simulator first" (no project
device, or the chosen one is gone); left out when Own can be turned on, and when it is on already.

`sim.setOwn` is idempotent. `own: true` makes the device (`CONFLICT` `no-branch` when detached, `CONFLICT` `busy`
while the worktree is held for a remove, move or promote; `NOT_FOUND`
`no-device` "Choose the repository's simulator first" without a listed project device); `own: false` deletes it. Two
calls at once for one branch make one device. `TOOL_ERROR` `off` comes before any helper call. `sim.setBootLimit`
tells every connection the plugin changed (`plugins.changed`).

There is no `sim.setProjectDevice`: a client writes the setting with core's
`repo.setPluginSettings {projectId, repoId, pluginId: 'sim', values: {projectDevice}}`.

Event `sim.device {udid, state}`: a simulator changed state (anywhere: Xcode, `simctl` or Trek). Sent to every
project where the plugin is on.

Event `sim.owned {projectId, worktreeId}`: that worktree's own simulator was made, deleted, forgotten or dropped
(gone outside Trek). Sent to the project's windows, where the plugin is on; a client asks `sim.worktreeDevice` again.

Event `sim.agentTouch {udid, x, y, kind, toX?, toY?}` (S4): an agent tapped (`kind: 'tap'`, once the tap went through)
or started a swipe (`kind: 'swipe'`, from `x, y` to `toX, toY`) on that device. Coordinates are fractions 0–1 of the
picture. Sent to the project's windows, where the plugin is on; the column draws it (see Agent tools).

## Stream

`/sim/stream?projectId=…&worktreeId=…` on the server's port (and the phone listener). The first client frame must be
a text `hello` (with a numeric `protocolVersion`, 2) within 5 s, with the main socket's rules (token, `Authorization` header, or the web sign-in cookie;
no pairing codes, and the Local server's token is refused on the phone listener). The server then sends:

- text `{"type":"format","codec":"avc1.…","width":W,"height":H,"udid":…}`; again when the codec or the size changes (see Input, rotation);
- binary messages, one per access unit: `u32be flags` (bit 0 = keyframe) · `u64be timestampMicros` · H.264 Annex-B AU.

A server without the stream (an older one, or one where the plugin isn't available on its OS) treats the path as the
main socket and answers the `hello` with a `welcome`: a client that gets a `welcome` here closes the socket and treats
it as "no stream".

Each viewer starts at a keyframe. A viewer more than 512 KiB behind skips to the next keyframe (one is requested
once it has drained). Viewers joining a running stream share one keyframe request per 500 ms. The stream is fixed at 0.5 scale and
30 fps. Heartbeat is the main socket's.

| Close code | Meaning |
|---|---|
| `4001` | no `hello` in 5 s, or a first frame that is not one |
| `4002` | unsupported `protocolVersion` |
| `1002` / `1003` | `1002`: the first message isn't a valid `hello` (bad JSON or fields); `1003`: a binary message from the client, at any time. Text after the hello is the plugin's (sim ignores what isn't valid input) |
| `4003` | bad token (after 500 ms), or a revoked one or web sign-out |
| `4004` | sim: no device chosen or it is gone, unknown worktree, not booted, the stream ended, trek-sim restarted, the stream failed to start, or an unexpected error |
| `4005` | sim: the plugin is off for the project, `projectId` missing or unknown, or trek-sim is unavailable or stopped |
| `1011` | the server: the stream failed to start or asked for an invalid close code |
| `1001` | the server is shutting down, or phone access was turned off |

## Client

`client/` is the plugin's client half, shown by the desktop app and the web client (not the phone app).

**The column.** While the plugin is on, a Simulator chip (a phone outline) sits in each worktree's header; it
toggles the Simulator column, a `worktreeSide` slot beside the terminal. Only one side column shows at a time (the
first open one). Whether it is open and how wide (default 380 px, 260 to 720, and always leaving the terminal 320 px)
is remembered per project in the window's storage. Drag the handle on its left edge to resize it, or focus it and use
Left/Right (16 px, 64 px with Shift). The column is per worktree: switching worktrees starts a fresh one. Its header
shows the device's name, its state, and a Boot or Shut down button where that fits; a worktree the server doesn't
know yet shows "This worktree isn't known to the server yet".

**Own simulator (S3).** Once the worktree has a device, or a reason it can't have its own, the header shows an
Own simulator toggle ("Making…" and "Deleting…" while a change runs). Turning it on makes the worktree's own device
and the column moves to it. Turning it off deletes that device, so it asks first in place: "Delete own simulator?"
with Delete and Cancel (Escape cancels). While Own can't be turned on, the toggle is disabled with `ownProblem` as its
tooltip (it can always be turned off). A failure shows beside it until the next successful check. A worktree on the
repository's device with others shows "Shared with N worktrees" (they all see the same screen). The column follows
`sim.owned` from any window or the server.

**Settings → Simulator.** Pick the repository's simulator from the server Mac's devices, grouped by runtime (newest
first), or None. Worktrees' own simulators are left out of the list (unless one is already the chosen device).
Below it, "Own simulators booted at once" reads and sets the server's boot limit (1 to 10; for every project on the
server), saved on blur or Enter. It writes `projectDevice` through `repo.setPluginSettings` (see Wire and Settings). A device that
is gone shows as "Missing (udid)" with a warning; an unavailable simulator shows its reason. An open column notices
the change (the window's repository settings, not a server event) and switches to the new device's state and stream.

**What the column shows.**

| State | Shown |
|---|---|
| Unavailable | the `sim.status` problem (wrong Xcode, no helper, gave up after crashes) |
| Off | "The iOS Simulator plugin is off for this project" |
| No device | "Choose a device in Settings → Simulator" |
| Shut down | "The simulator is shut down" with Boot; "Shutting down…" with a spinner while it does |
| Booting | "Booting…" with a spinner |
| Connecting | "Connecting…" with a spinner; once a frame has been drawn, the last frame stays, grayed, with "Reconnecting…" |
| Live | the canvas; until the first frame decodes, the spinner (over the last frame, if there is one) |
| No stream | "This server can't stream the simulator (update trek-server)" |
| Unsupported | "This browser can't play the simulator (WebCodecs/H.264)" |
| Error | the message, with Retry |

The stream's close code decides the next state:

| Close | The column |
|---|---|
| `4100` (the server answered the `hello` with `welcome`: no `/sim/stream`) | No stream |
| `4101`, "plugin turned off" | Off |
| `4101`, "renderer not reading" (the desktop relay stopped a stream the renderer wasn't keeping up with) | Connecting; retried with the back-off |
| `4101`, any other reason (the window has no connection to open the stream on, or the open was refused) | Error "Not connected to the server" |
| `4003` | Error "Not signed in to this server" |
| `4004` | Connecting; the device is asked about again (not booted, stream ended, trek-sim restarted) and the stream reopens after the back-off if it is booted |
| `4005` | Connecting; `sim.status` is asked first (plugin off, or trek-sim unavailable or stopped) |
| `1001`, `1006`, `1012` (the server went away or restarted, the connection dropped, a stream socket that never opened, or the desktop app's server entry removed or re-pointed) | Connecting; retried with the back-off, a failed request included, and at once when the window reconnects (`onChanged`) |
| anything else | Error "The simulator stream closed: reason" (or the code), with Retry |

Back-off: 1, 2, 5, 10, 20, then 30 s between tries; a stream that stayed up 10 s starts it over. A device event
(`sim.device`) that says the device booted opens the stream at once, one that says it shut down closes it.

Decoding: after a decode error the decoder restarts from the next keyframe; three failures in a row with no frame
between show Error "Couldn't decode the simulator stream" (Retry reconnects). WebCodecs missing or not accepting the
codec shows Unsupported. WebCodecs exists only in a secure context (HTTPS or loopback): a web client served over
plain HTTP from another host shows "This browser can't play the simulator".

**Transport.** The plugin's `host.openStream('stream', {projectId, worktreeId})` sends the `hello` itself. On the
desktop the socket lives in the main process, which relays it: the server token never reaches the renderer. The
renderer acks the bytes it has consumed; main forwards at most 2 MiB unacked, drops deltas past that (and, once it
has, every delta until the next keyframe), refuses even keyframes at 8 MiB, and closes a stream whose renderer
has acked nothing for 30 s while 2 MiB or more is waiting, with `4101` "renderer not reading". It finds keyframes by bit 0 of each chunk's first `u32be` (see PROTOCOL.md).
The web client opens the socket from the page to its own origin, which the session cookie authenticates; it has no
relay backpressure, so the decoder drops deltas itself when more than 8 chunks wait to decode. After any drop the
picture can freeze until the next keyframe (trek-sim sends one every 2 s).

Known limits: one side column at a time.

## Phone and tablet (S5)

The phone and tablet app (`apps/mobile`) shows a worktree's simulator on its own Simulator screen, opened from the
worktree screen's Simulator row. It is **view-only**: the picture, agents' touch markers, and Boot or Shut down; no
touch, keyboard, button or rotation input, and Own is set from the desktop.

**What's reused.** The picture is a WebView page (`apps/mobile/src/sim/page.ts`, bundled by the app's
`scripts/build-terminal.mjs`) running the desktop column's own code: `client/controller.ts` (the state machine and
its close-code table above), `client/view.ts`, `client/decoder.ts` (WebCodecs), `client/markers.ts`, and the web
client's `src/web/browserStream.ts` transport. The column's texts are kept, with the phone's own words for
"Unsupported" and "No device".

**The stream.** The page opens `/sim/stream` itself, a real WebSocket from the WebView to the server the app is paired
with, and sends the phone's token in the `hello` (`openPluginStream`'s `token`). At start it narrows its
Content-Security-Policy to `connect-src` the server's own origin, so the token-bearing socket can go nowhere else.
The page is an inline `about:blank` page, so its upgrade carries `Origin: null`: with the web client on, a plugin
stream's upgrade takes exactly that Origin (the main socket still refuses it; PROTOCOL.md, "The socket"). Such a
socket is never signed in by the web session cookie (the cookie counts only with this host's Origin), so it needs
the token.

**Requests and events go through the app.** The page has no main socket: its four `sim.*` requests (`status`,
`worktreeDevice`, `boot`, `shutdown`) are posted to the app, which sends them on its own connection with the
desktop's timeouts and posts the reply back (`apps/mobile/src/sim/bridge.ts`, `bridgeApi.ts`). Each page gets a
session nonce at start, carried on its requests and the replies, so a reply meant for an earlier page never settles a
request on a new one. The app forwards `sim.device` and `sim.agentTouch`, and this project's `sim.owned` as a recheck;
it holds the project topic itself so those reach it. As the column, the page checks again when the app's connection
comes back and when the worktree's repository's project device changes (the project topic's repository settings). The
header (device, state, Own or Project device, "Agent" for 2 s after an agent's touch, Boot or Shut down, Retry) is
the app's, from the view the page posts.

**The row.** The worktree screen shows the Simulator row when the server lists the built-in `sim` plugin as
available (a macOS Apple silicon server) and it is on for the project; there is no `sim.status` call for it. A
server that can't run it (no Xcode 27) shows its problem on the Simulator screen. If the plugin is turned off while
the screen is open, it shows "The iOS Simulator plugin is off for this project." The demo server has no simulator.

**Lifecycle.** The page, and its stream, live only while the screen is focused and the app isn't in the background:
leaving the screen or backgrounding the app closes the stream, and coming back loads a fresh page and stream. An
inactive app (Control Center, a call's banner) keeps it. A WebView whose content process died (iOS) or whose renderer
went (Android) is loaded again.

**WebCodecs.** Decoding needs WebCodecs H.264 in the WebView: iOS 16.4 or later (WKWebView), and Android's System
WebView. Without it the screen shows "This device can't decode the simulator's video". Checked on iOS 27.2 (Safari on
an iPhone 17 Pro simulator): `VideoDecoder` present, `avc1.42E01F` and `avc1.640028` supported, `ws://` binary
frames over loopback and the LAN.

**View-only is the app's rule, not the server's.** The phone app never sends input frames, but the server doesn't know
a phone's stream from any other: a client holding a token can send input on `/sim/stream`, as the desktop and web
clients do.

## Input

Viewers send input as JSON text messages on `/sim/stream` after the `hello`. After the hello, a text message that
isn't valid input (bad JSON, an unknown `t`, a field out of range) is ignored; only a binary message from the client
closes the stream (`1003`). Input is also dropped once the plugin is turned off for the project. Touch coordinates are fractions of
the current video frame, top-left origin. Validation is `shared/input.ts` (`parseInput`).

| Message | Fields | Rules |
|---|---|---|
| `touch` | `{t:'touch', phase, x, y}` | `phase` `down`, `move` or `up`; `x`, `y` finite, 0 to 1 |
| `tap` | `{t:'tap', x, y}` | a whole tap (S4, what agents send): trek-sim sends down, a ~50 ms hold and up in one HID send; `x`, `y` as `touch` |
| `key` | `{t:'key', dir, usage}` | `dir` `down` or `up`; `usage` an integer HID keyboard-page usage, 0x04 to 0xE7 (modifiers are 0xE0 to 0xE7) |
| `text` | `{t:'text', text}` | a non-empty string, at most 4096 UTF-16 units (`String.length`); typed as characters |
| `button` | `{t:'button', name}` | `home`, `lock`, `side`, `siri`, `volumeUp`, `volumeDown`, `shake` (`lock` and `side` both press the side button) |
| `rotate` | `{t:'rotate', to}` | `portrait`, `portraitUpsideDown`, `landscapeLeft`, `landscapeRight` |

Anyone who can see a device can control it: input has no permission of its own, it is the viewing permission
that opens the stream.

**The queue.** `server/inputQueue.ts` keeps one queue per device, shared by all its viewers, in front of trek-sim's
`input` op (one request per message, `{udid, event}`).

- One request is in flight per device; the rest wait in order.
- A `touch move` replaces a `move` from the same viewer queued right behind it; nothing else is coalesced.
- A device has one finger: the first viewer to press holds it until it lifts, and other viewers' touches are ignored
  meanwhile. A `tap` is refused while anyone's finger is down (its own viewer's too) and never holds the finger; taps
  are not coalesced. Keys are tracked per viewer.
- An `up` (touch or key) is never refused, even past the cap: a refused one would leave a finger or key down. A key
  `up` gets that only for a key the same viewer holds; an up for a key it never pressed is dropped.
- A viewer that leaves has its queued moves dropped, its finger lifted where it was and its held keys released.
- When a stream ends and the device is still booted, the stream viewers' queued input is dropped, a finger one of them
  held is lifted and their keys released; agents' input and an agent's finger are left alone (S4). A device that isn't
  booted any more has everything dropped and nothing to lift.
- Cap: 256 waiting per device (not counting the one in flight). Past it a new move is dropped and any other message
  takes a queued move's place, or is refused when there is none. It logs once, and again only after the queue has
  drained below half. A failed send is logged at most once a minute per device and the queue goes on.
- Timeouts: the server waits 55 s for an `input` reply, trek-sim 50 s for the op. The first touch after a boot can
  wait for the HID connection (about 40 s; trek-sim warms it in the background when a stream starts), as can typing
  4096 characters.

**trek-sim.** The `input` op takes `{udid, event}` with the same event shapes. `text` is typed through the
simulator's keyboard layout; characters it can't type (an emoji, say) are skipped and the rest is typed. With
`settle: true` (agents' `sim_type`; the column never sends it) trek-sim replies only once the guest has taken the keys
(about 80 ms more), and the tool waits another 700 ms: a field's first text can take ~600 ms to show, and an agent
that looks right away and sees an empty field types it again. The reply
says how many were left out (`{skipped: n}`); the viewer isn't told (input is fire-and-forget), and the server logs a
skip at most once a minute per device, as it does a failed send. `lock` presses the side button (the separate lock
path does nothing on iOS 27), so it is the same as `side`: a press locks the device, and a second one while locked
turns the screen on, as on the hardware. When a stream starts, trek-sim also turns the hardware keyboard on for the device. That setting
persists per device: it outlives Trek (and the stream) and keeps the software keyboard hidden until it is turned off
in the simulator (I/O → Keyboard → Connect Hardware Keyboard). The event
`streamResized {streamId, width, height}` says the encoded size changed (a rotation). The server then updates the
stream's size, re-sends `format` to every viewer (each reconfigures its decoder and starts again at a keyframe) and
asks trek-sim for a keyframe, since trek-sim sends none for a resize.

**The column.** While the stream is live and a frame has drawn, the picture takes input; otherwise the header buttons
are disabled and anything sent is dropped.

- Click and drag are a touch (primary button, moves coalesced to one per animation frame; a drag that leaves the
  picture goes on, clamped to its edge). A trackpad scroll is a swipe (a virtual finger that lifts 120 ms after the
  last wheel event); a pinch is ignored. No touch starts from a picture left over from before a rotation.
- Click focuses the picture, and typing goes to the simulator ("Typing goes to the simulator — Esc to leave" shows
  while it has focus). Esc leaves (gives the keyboard back to Trek); Tab goes to the simulator, as do the arrows.
  Losing focus releases every key held.
- Keys go as HID usages from the physical key (`KeyboardEvent.code`; letters, digits, F1 to F12, punctuation,
  navigation, modifiers). Shift, Alt (and Control on macOS) go down on the device just before the next key that
  needs them. The simulator doesn't repeat a held key, so each of the OS's repeats is sent as an up and a down (the
  key stays down): holding Backspace keeps deleting.
- The shortcut rule: the shortcut modifier (Cmd on macOS, Ctrl on Windows and Linux) is never held on the device.
  Combos with it go to Trek, except A, C, X and Z, which become a Cmd combo on the device (select all, copy, cut,
  undo); their repeats are not sent. Cmd/Ctrl+V pastes the clipboard's text as `text` (cut to 4096 units); characters
  the simulator's keyboard layout can't type are left out (see above).
- Header buttons: Home; Rotate (portrait to landscape left and back; Shift-click goes the other way, to landscape
  right; the column remembers what it asked for, since a portrait-only screen turns the device but not the picture); and a ⋯ menu with Lock (the side
  button), Siri, Volume up, Volume down and Shake.

## Agent tools

S4: MCP tools (on the project's trek-dev MCP, listed only in projects where the plugin is on, and never on a machine
where trek-sim can't run: an Intel Mac) that let an agent session
look at and drive its worktree's simulator: the worktree's own simulator when it has one, else its repository's
project device, as the column. The MCP token is per project, so every tool takes `terminalId` (required; the session's
`$TREK_TERMINAL_ID`) and acts on that session's worktree. A Global session has no worktree: refused with "The Global
session has no worktree; the simulator tools act on a worktree's simulator". An unknown terminal is "No session with id
…". `terminalId` only picks the worktree: any session in the project can name any other session's (the same trust as
`send_keys`, since the token is the project's). The tools' instructions (appended to the MCP's): "The sim_* tools see and drive this worktree's iOS simulator
(pass your $TREK_TERMINAL_ID): sim_screenshot and sim_describe_ui to look (coordinates are points),
sim_tap/sim_swipe/sim_type/sim_press to act, sim_install_app and sim_launch_app for your build; TREK_SIM_UDID is the
device for xcodebuild/simctl."

**Coordinates are device points**: the space `sim_describe_ui`'s frames are in, and a `sim_screenshot` at its default
size (one pixel per point), so an agent taps what it sees at its pixel position. The server turns points into the input
queue's 0–1 fractions with trek-sim's rotation-aware `screenInfo`; after a rotation the agent takes a new screenshot.

| Tool | Args (besides `terminalId`) | Result | Bot tier |
|---|---|---|---|
| `sim_device` | none | `{udid, name, runtime, deviceType, state, own}`, or `{udid: null, problem}` when the worktree has no device | free |
| `sim_boot` | none | `{udid, state: 'booted'}`, through the boot limit like the column's Boot (it may shut down another worktree's own simulator, the least recently used one nobody is watching) | always ask |
| `sim_shutdown` | none | `{udid, state: 'shutdown'}` | always ask |
| `sim_use_own_device` | `own` (boolean) | as `sim_device`, after `sim.setOwn` | always ask |
| `sim_screenshot` | `maxWidth?` (64–4096) | two content items: a PNG image, then text `{width, height, pointWidth, pointHeight}` (the image's size and the screen's points) | free |
| `sim_describe_ui` | none | compact JSON text `{width, height, elements: [{role, label, value?, frame: {x, y, width, height}}], truncated?}` in points, at most 1000 elements; empty values and blank labels left out, frames to 0.1 point | free |
| `sim_tap` | `x` and `y` (points), or `label` | `{x, y}`: the point tapped | always ask |
| `sim_swipe` | `from {x, y}`, `to {x, y}`; `durationMs?` (50–3000, default 300) | `{}` | always ask |
| `sim_type` | `text` (1–4096 UTF-16 units) | `{}`, or `{skipped: n}` for characters the keyboard layout can't type | always ask |
| `sim_press` | `button`: `home`, `lock`, `siri`, `volumeUp`, `volumeDown` or `shake` | `{}` | always ask |
| `sim_open_url` | `url` (absolute: `https://…` or an app scheme; `file:` refused) | `{}` | always ask |
| `sim_install_app` | `path` (a `.app` directory inside the worktree, absolute or relative to it) | `{bundleId}` | always ask |
| `sim_launch_app` | `bundleId`; `relaunch?` (kill it first if it is running) | `{pid}` | always ask |
| `sim_logs` | `lines?` (1–1000, default 100), `seconds?` (1–300, default 60), `process?` or `bundleId?` (not both) | two text items: `{truncated, timedOut?}` as JSON, then the lines as plain text | free |

Results are JSON text except `sim_screenshot`'s, `sim_describe_ui`'s and `sim_logs`' content items (see PROTOCOL.md's
MCP result shape). The tiers are the bot's policy
(`src/host/bot/policy.ts`): the four that only look are free, the rest always need the user's approval whatever
`POLICY.json` says.

- **Not booted.** Every tool but `sim_device`, `sim_boot`, `sim_shutdown` and `sim_use_own_device` needs the device
  booted, and says "The simulator isn't booted; call sim_boot" otherwise (nothing auto-boots). trek-sim's own
  `BAD_STATE` answers the same when it says not booted (the device shut down meanwhile), "The simulator is still
  booting; try again in a moment" during a boot, and trek-sim's message otherwise. An input that finds the device no
  longer booted (trek-sim's `NOT_FOUND` "no booted device") answers "isn't booted" too.
- **The shared finger.** Taps and swipes go through the column's per-device input queue (with no stream needed): one
  finger per device, first come. Each agent gesture is a viewer of its own (ids below 1; stream viewers count from 1),
  so a gesture lifts only its own finger. A tap is one `tap` event (down, a ~50 ms hold and up sent together, so it can't
  turn into a long press); a swipe is down, moves and up. While the person holds the finger, or another agent's gesture
  does (one agent gesture at a time per device), a tap or swipe is refused: "The person is touching the simulator; try again in a moment" /
  "Another agent is touching the simulator; try again in a moment". Text and buttons never conflict over the finger,
  but like any input they are refused when the device's input is backed up. Once a swipe's down went in, its up is
  always sent, even when a move fails. A swipe moves every ~16 ms along the line. Closing the column (the stream ends
  while the device stays booted) lifts the person's finger and drops the viewers' queued input but leaves agents'
  input and an agent's finger alone; a device that leaves booted drops everything.
- **Tap by label.** `sim_tap {label}` reads `describeUi` and takes the elements (with a non-empty frame) whose label is
  exactly `label`. One: its frame's centre is tapped. None: "No element is labelled “…”", with up to 10 similar labels
  (case-insensitive contains). Several: "N elements are labelled “…”; tap one by point: Button at (40, 600) 120×44; …".
- **Install path.** The path and the worktree are both `realpath`ed, and the app must be strictly inside the worktree
  (`isInside`) and a directory ending `.app`; else `PATH_DENIED` ("The app must be inside this worktree …", "… is not a
  .app directory"). A symlink pointing out is refused by where it leads, and trek-sim is given the checked realpath.
  This is defence in depth, not a boundary proof against races: a session that can write the worktree could still
  swap a directory on the checked path between the check and the install, and what the bundle holds (symlinks inside
  the `.app` included) is not checked; it can put anything in its own build anyway.
- **Logs.** `process` (an exact process name) and `bundleId` (an installed app's, turned into its executable name by
  trek-sim) must be 1–255 letters, digits, `.`, `_` or `-`: they go into `log show`'s predicate, never free text. Without a
  filter a long window can take ~25 s; a filter is much faster. `truncated` when lines were left out; `timedOut` when
  `log show` was stopped early (the newest lines are the ones missing). Every line costs the agent's context: the tool
  says to ask for only as many as it needs.
- **URLs.** `sim_open_url` takes any absolute URL but `file:` ("file:// URLs aren't opened; use https:// or an app
  scheme"), and opens it as parsed (normalized), so what was checked is what opens.
- **Use.** Every tool call counts as using the device for the boot limit's least recently used, and an agent's input
  (tap, swipe, type, press) counts as watching it for the next minute (see Boot limit).
- **The first look after a boot.** An accessibility read within ~2 s of a boot breaks the device's accessibility until
  its next boot, so trek-sim waits for a device booted moments ago before reading it, and refuses a boot still in
  flight ("The simulator is still booting; try again in a moment"). The first `sim_describe_ui` (or label tap) after
  `sim_boot` can take ~20 s; the tool waits up to 30 s. Codex sessions get `mcp_servers.trek-dev.tool_timeout_sec=930`
  so its own per-call limit doesn't cut a slow tool short.
- **Markers.** Each tap, and each swipe once its down went in, emits `sim.agentTouch`; the column draws a ring (tap) or
  a line with an end ring (swipe) over the live picture of that device, fading over ~600 ms, and the header says
  "Agent" for 2 s. Nothing is drawn while the column isn't showing that device live.

## Settings

`projectDevice` (a simulator's UDID), per repository, in the plugin's repository settings: the device every worktree
of the repository uses unless it has its own simulator. The boot limit is server-wide, in `devices.json` (below).

## Own simulators

A worktree can have its own simulator (S3): a **fresh, empty** device with the project device's device type and
runtime (the same model and iOS version), named `Trek – <repo> – <branch>` (at most 100 characters). It is not a
clone: CoreSimulator refuses to clone a booted device, and the project device usually is one. Nothing is copied
(apps, settings, data).

- **Keyed by branch.** A record is project + repository + branch, not the worktree id, so the device follows a
  promote (the record also keeps the id of the worktree it was made for). A detached worktree can't have one. A
  worktree switched to another branch is back on the project device (or that branch's own one); its old branch's
  device stays while that worktree's row is there, and goes at the first start's sweep after the row is gone.
- **Own off** deletes the device (the column asks first). A device that has since become a repository's project
  device is never deleted: Trek forgets it instead.
- **Gone outside Trek.** A recorded device the helper no longer lists is dropped at the next lookup: the worktree is
  back on the project device, logged, with `sim.owned`.
- **Teardown.** Before a remove or a move (not a promote: the branch carries on), the confirm lists `sim:destroy`,
  "Delete this worktree's simulator “<name>”", ticked. Ticked: the device is deleted. A failed delete never blocks
  the remove: the remove still goes through and its result still lists the item as done (core can't tell), the
  failure is logged as a warning, and the record is kept, so the device is deleted at the next start where trek-sim
  works. Unticked: Trek forgets the device and it stays on the Mac
  as an ordinary simulator. The forget comes from the `worktree.removed` activity (`worktree.remove` and
  `move.finish` both send it), once no present worktree of the repository has the branch; where the plugin is off
  for the project that activity isn't heard, and the sweep forgets it instead.
- **The sweep.** 15 s after the server starts (after the git poller's first pass has corrected the saved worktree
  rows), when there are records and trek-sim can run on the machine. A record stays while its project has the row it
  was made for (on any branch), or its repository has a row on the branch or any detached row (a rebase, bisect or
  `checkout <sha>` in progress), present or missing (a missing row's device is kept: removing the row through Trek
  offers the delete). Otherwise (the rows were dropped outside a Trek remove) the device is deleted, or only
  forgotten where the plugin is off for the project. A project that isn't found may be one whose file failed to load
  this time: the record is marked (`goneSince`) and its device deleted only at a later start that still can't find
  the project a day after the mark; a start that finds it clears the mark. A recorded device that no longer exists is
  dropped. The helper unavailable: nothing changes. A failed delete keeps the record for the next start.
- **Only Trek's own.** `delete` is only ever sent for a recorded udid, never for a repository's project device (of
  any project a record belongs to; that record is forgotten instead). Changes for one branch run one at a time (Own
  on/off, teardown, sweep). Own on is `CONFLICT` `busy` while the worktree is held for a remove, move or promote.

**Boot limit.** Server-wide (it is about the Mac's memory), a whole number from 1 to 10, default 3. Before Trek boots
an own simulator (`sim.boot`), the other own simulators that are booted or booting (or being booted by Trek) count;
at the limit, Trek shuts down (never deletes) as many as it takes: ones nobody is watching first (no `/sim/stream`
viewer, and no agent input in the last minute), then the least recently used. Used means made, booted by Trek, a
viewer opening its stream, or an agent tool call on it. Project
devices are never counted or shut down. A failed shutdown is logged and the boot goes on. The checks run one at a
time across the server. Devices booted outside Trek count when listed booted, but the limit is only applied at Trek's
own boots.

**`devices.json`** (`<dataDir>/plugins/sim/devices.json`, 0600, written atomically):

```json
{ "version": 1, "bootLimit": 3,
  "own": [{ "udid": "…", "projectId": "…", "repoId": "…", "branch": "feature-x", "name": "Trek – a – feature-x",
            "createdAt": 1764580000000, "lastUsed": 1764580000000, "worktreeId": "…", "goneSince": 1764580000000 }] }
```

`worktreeId` is left out of records made before it was kept; `goneSince` is there only while the project is missing.
A file that can't be read is set aside as `devices.json.bad` and Trek starts with no records; one with records Trek
can't read keeps the rest, and the original is copied to `devices.json.bad` first. `lastUsed` is saved at most once
a minute per device. A failed save is logged; what the server holds stays in effect and the next save writes it all.

## Session env

An agent session in a worktree of a project where the plugin is on starts with `TREK_SIM_UDID`: the worktree's own
simulator when it has one, else its repository's project device; left out when there is neither, or on an Intel Mac
(where trek-sim can't run) (S3, the plugins' `sessionEnv` hook; a plugin's names must start `TREK_<ID>_`, here
`TREK_SIM_`). It is read at launch from the plugin's records and settings, with no helper call and no check that the
device still exists.

## Helper

`native/trek-sim` is a SwiftPM package (`npm run sim:build`, binary `native/trek-sim/.build/release/trek-sim`, arm64). The
server finds it in this order, first existing wins:

| Run mode | Candidates, in order |
| --- | --- |
| any | `TREK_SIM_PATH` (an absolute path; a relative one is refused) |
| Trek.app (`Resources/app.asar/out/server/trek-server.cjs`) | `Trek.app/Contents/Resources/bin/trek-sim` (outside the asar; spawn can't run a file inside it) |
| server tarball / bundle (`trek-server.cjs`) | `bin/trek-sim` beside the bundle, `../bin/trek-sim`, then the dev build at `../../native/trek-sim/.build/release/trek-sim` |
| from source | `<repo>/bin/trek-sim`, then the same dev build (`npm run sim:build`) |
| last | `trek-sim` on PATH |

Candidates inside an `app.asar` path are never used. `TREK_SIM_DEBUG=1` makes
it log CoreSimulator detail to stderr. One helper runs per server, started on first use and restarted with back-off
when it crashes. It talks length-prefixed JSON and video frames on stdio. It links a vendored copy of Facebook's idb
(commit 6109eb239979a5ff2550f86502307d0afb5c6889, MIT; `native/trek-sim/vendor/idb`).

S3 ops: `create {fromUdid, name}` → `{device: {udid, name, state, runtime, deviceType}}`, a new shut-down device
with `fromUdid`'s device type and runtime (`NOT_FOUND` when `fromUdid` is missing; it sends no `deviceState` for the
new device); `delete {udid}` → `{}`, which ends the device's streams, shuts it down and deletes it (`NOT_FOUND` when it
is missing). The server waits up to 120 s for each. A create that fails or times out may still have made the device:
it isn't recorded, so Trek never deletes it (logged with the name).

S4 ops (the agent tools'), all `NOT_FOUND` for a missing device and `BAD_STATE` "not booted" when it isn't booted:

| Op | Params | Result |
|---|---|---|
| `screenInfo` | `{udid}` | `{width, height}`: the screen in points, rotation-aware |
| `screenshot` | `{udid, maxWidth?}` | `{png, width, height}`: base64 PNG at the point size, or `maxWidth` (64–4096) wide when narrower (aspect kept, never scaled up); works while a stream runs |
| `describeUi` | `{udid}` | `{width, height, elements, truncated?}`: the frontmost app's accessibility tree, flattened depth-first, elements without a usable frame left out, at most 1000; waits for a just-booted device to settle, `BAD_STATE` "still booting" during a boot |
| `openUrl` | `{udid, url}` | `{}`; `FAILED` for a URL that isn't absolute |
| `install` | `{udid, path}` | `{bundleId}`; `FAILED` unless `path` names an existing `.app` directory |
| `launch` | `{udid, bundleId, relaunch?}` | `{pid}`; `NOT_FOUND` when it isn't installed |
| `logs` | `{udid, seconds?, lines?, process?, bundleId?}` | `{text, truncated, timedOut?}`: `log show --last <seconds>s --style compact` in the simulator (seconds 1–600, default 60; lines 1–1000, default 100) |

The server's timeouts (`SLOW_OPS` in `helper.ts`): `screenshot` 15 s, `describeUi` 20 s (the tools pass 30 s),
`openUrl` 20 s, `install` 120 s, `launch` 60 s, `logs` 30 s; `screenInfo` the default 5 s.

`npm run sim:smoke` boots a throwaway simulator with the real helper, streams for 3 s and deletes it (macOS, Xcode 27;
not part of `npm test`).

## Code

`manifest.ts`; `client/` (`SimColumn.tsx`, `SimChip.tsx`, `DeviceSettings.tsx`, `controller.ts` the state machine, `view.ts` what each state shows, `inputController.ts` and `keymap.ts` and `pointer.ts` input, `decoder.ts` WebCodecs, `api.ts`); `shared/` (helper frame and stream chunk encoding, `input.ts` input messages); `server/` (`helper.ts` the process and its
requests, `devices.ts` the device list, worktree lookup, Own on/off and the boot limit, `owned.ts` the
`devices.json` records, `lifecycle.ts` the teardown, `sweep.ts` the start-up sweep, `handlers.ts` the `sim.*`
methods, `streams.ts` the `/sim/stream` fan-out, `inputQueue.ts` the per-device input queue (shared by the viewers
and agents), `agentInput.ts` agents' taps, swipes, text and buttons in points, `tools.ts` the MCP tools,
`helperPath.ts`, `index.ts`); `client/markers.ts` places `sim.agentTouch` over the picture. The phone's
Simulator screen is in `apps/mobile` (`src/sim/` the WebView page and its bridge, `src/logic/sim.ts`, and
`app/project/[serverId]/[projectId]/simulator/[worktreeId].tsx`).
