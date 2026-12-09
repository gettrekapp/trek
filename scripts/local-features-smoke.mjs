// scripts/local-features-smoke.mjs — the features of a Local server window (4c): this machine's
// (VS Code, Reveal, skills) and the server's machine's (docker, environments, stacks: 5a), which for
// Local is this machine too.
//
// Run: npm run smoke:local-features   (builds the app with out/server, then runs this script)
//
// The built app is launched with a temp HOME (so its supervisor starts the run's own Local server,
// in ~/.config/trek-server/local-dev) and a temp --user-data-dir. Stubs on PATH stand in for
// colima, docker and code: each records how it was called, and colima lists a running VM for the
// feature branch plus a crash leftover. The HOME's shell startup file (smokeShell.mjs) puts them
// first, for main's fixPath (the Local server it spawns inherits that PATH, and runs docker and
// colima since 5a) and for the server's agents. The project is made on the Local server through the SDK: a repository with a
// docker/stack/stack.sh stub and a project skill, and a worktree on feature-x. Then the window opens
// it, and through the DOM it checks:
//   - main's row: Open in VS Code and Reveal call main with the repository's path; the Docker tab
//     is there, and its compose menu runs `docker compose up -d` in the repository;
//   - the hand-over (5b): the app's Linear and ElevenLabs keys and voice settings are the Local
//     server's (its secrets file and the voice plugin's config.json), asked of neither service;
//     Busy is the voice plugin's app pref;
//   - Settings show Linear, Voice and Environments; the environments switch is saved on the server
//     (repo.update), and the environments poll starts (the tool check, colima list);
//   - the feature row's env badge; its tabs: Changes, Notes, Env, Stack, Settings; its header's
//     env chip; VS Code with the worktree's path; the Env panel's VM; its variables, saved on blur;
//   - a session's skill menu lists the worktree's skill and types it into the server's pty;
//   - Delete worktree asks in the window (plugins E3), a box each for the stack and the VM (the
//     server's teardown plan), and (a file written before it is confirmed) about its uncommitted changes, which the server refuses
//     before it runs `stack.sh destroy` and `colima delete <profile> --force`; then it removes the worktree;
//   - the upgrade (5a): the app's environments registry and its running stack's pid and log, as a
//     pre-5a Trek left them in userData, are the Local server's now: the VM it knew is no orphan,
//     the stack's `up` still counts as running and its log shows, and the delete stops it first;
//   - no console or page errors.
// The same window on a remote server (no `local`) is smoke:v2's (none of this machine's controls,
// Linear on) and smoke:server-env's (docker, environments and stacks on the server's machine).
//
// Prints LOCAL FEATURES SMOKE PASS (n checks) or LOCAL FEATURES SMOKE FAIL and exits 0 or 1.
import './smokeGh.mjs'
import { openPlugin, openSettingsTab } from './smokeSettings.mjs'
import { _electron as electron } from 'playwright-core'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import electronPath from 'electron'
import { PtyStream, ServerConnection, globalSocketFactory } from '../src/shared/client/index.ts'
import { parseLocalInfo } from '../src/shared/localServer.ts'
import { isLocalServerCommand } from '../src/main/localServerRules.ts'
import { alive, closeApp, killIfOurs } from './smokeTeardown.mjs'
import { SMOKE_SHELL, writeShellRc, stubsFirstOnPath, homeEnv, smokeLocalProfile, SERVER_HAS_ENVS, NO_ENVS } from './smokeShell.mjs'
import { defaultDataDir } from '../server/src/dataDir.ts'
import { deriveProfileName } from '../plugins/colima/shared/environments.ts'
import { fileURLToPath } from 'node:url'
import { realPath } from '../src/host/pathContainment.ts'
import { writeFakeAgent, isFakeAgentCommand } from './fakeAgent.mjs'

const WATCHDOG_MS = 180_000

const checks = []
const failedChecks = []
/** A file's permission bits; Windows has none (its files are guarded by the user profile), so there both sides read NO_MODES. */
const NO_MODES = 'no file modes on Windows'
const modeOf = (path) => (process.platform === 'win32' ? NO_MODES : statSync(path).mode & 0o777)
const mode = (bits) => (process.platform === 'win32' ? NO_MODES : bits)
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  checks.push(ok)
  if (!ok) failedChecks.push(name)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, expected, ms = 15_000) => {
  const deadline = Date.now() + ms
  let value = await fn()
  while (JSON.stringify(value) !== JSON.stringify(expected) && Date.now() < deadline) {
    await sleep(200)
    value = await fn()
  }
  return value
}
/** fn's first truthy value, or its last one after `ms` */
const first = async (fn, ms = 15_000) => {
  const deadline = Date.now() + ms
  let value = await fn()
  while (!value && Date.now() < deadline) {
    await sleep(200)
    value = await fn()
  }
  return value
}

// ---- Fixtures --------------------------------------------------------------

const root = fileURLToPath(new URL('..', import.meta.url))
const work = realPath(mkdtempSync(join(tmpdir(), 'trek-local-features-smoke-')))
const home = join(work, 'home')
const userData = join(work, 'user-data')
const profile = smokeLocalProfile(home, 'dev')
const infoPath = join(profile, 'local.json')
const logPath = join(profile, 'server.log')
mkdirSync(profile, { recursive: true })

// The repository: a stack.sh stub that records its calls, a project skill, and .trek/ ignored (a
// stack's state dir there must not make the worktree dirty).
const repo = join(work, 'repos', 'app')
const calls = (name) => join(work, `${name}-calls`)
// Each call line starts with a sequence number shared by every stub ("<n>#<call>"), for the order.
const seqLines = (name) =>
  (existsSync(calls(name)) ? readFileSync(calls(name), 'utf8').split('\n').filter(Boolean) : []).map((line) => {
    const at = line.indexOf('#')
    return { seq: Number(line.slice(0, at)), call: line.slice(at + 1) }
  })
const callsOf = (name) => seqLines(name).map(({ call }) => call)
/** The sequence number of `name`'s first call matching `match`, or null */
const seqOf = (name, match) => seqLines(name).find(({ call }) => match(call))?.seq ?? null
// The next number, under a mkdir lock: the polls' stubs can run at the same time.
const seqFile = join(work, 'seq')
const seqLock = join(work, 'seq.lock')
const NEXT_SEQ = `next_seq() { while ! mkdir '${seqLock}' 2>/dev/null; do sleep 0.01; done; n=$(( $(cat '${seqFile}' 2>/dev/null || echo 0) + 1 )); echo $n > '${seqFile}'; rmdir '${seqLock}'; echo $n; }`
const seqPause = new Int32Array(new SharedArrayBuffer(4))
/** The stubs' next sequence number, from this process (under the same lock) */
const nextSeqSync = () => {
  for (;;) {
    try {
      mkdirSync(seqLock)
      break
    } catch {
      Atomics.wait(seqPause, 0, 0, 10)
    }
  }
  let n = 0
  try {
    n = Number(readFileSync(seqFile, 'utf8')) || 0
  } catch {}
  writeFileSync(seqFile, `${n + 1}\n`)
  rmSync(seqLock, { recursive: true, force: true })
  return n + 1
}
execFileSync('git', ['init', '-q', '-b', 'main', repo])
mkdirSync(join(repo, 'docker', 'stack'), { recursive: true })
writeFileSync(join(repo, 'docker', 'stack', 'stack.sh'), `#!/bin/bash\n${NEXT_SEQ}\necho "$(next_seq)#$PWD|$*" >> '${calls('stack')}'\n`, { mode: 0o755 })
mkdirSync(join(repo, '.claude', 'skills', 'smoke-skill'), { recursive: true })
writeFileSync(join(repo, '.claude', 'skills', 'smoke-skill', 'SKILL.md'), '---\nname: smoke-skill\ndescription: A skill from the worktree\n---\nSay hi.\n')
writeFileSync(join(repo, '.gitignore'), '.trek/\n')
execFileSync('git', ['-C', repo, 'add', '.'])
execFileSync('git', ['-C', repo, '-c', 'user.name=c', '-c', 'user.email=c@c', 'commit', '-q', '-m', 'init'])
const worktree = `${repo}-feature-x`
const featureProfile = deriveProfileName(repo, 'feature-x')

// The stubs. colima lists the feature branch's VM, running, and a leftover; docker answers `ps`
// with no containers and `compose ... ps` with no services; code records its arguments.
const stubs = join(work, 'stubs')
mkdirSync(stubs)
const stub = (name, body) => {
  writeFileSync(join(stubs, name), `#!/bin/bash\n${NEXT_SEQ}\n${body}\n`)
  chmodSync(join(stubs, name), 0o755)
}
stub('colima', `if [ "$1" = "--version" ]; then echo "colima version 0.0.0-stub"; exit 0; fi
echo "$(next_seq)#$*" >> '${calls('colima')}'
# Whether the worktree was still on disk when its VM went: the server's removal must come after.
if [ "$1" = "delete" ]; then [ -d '${worktree}' ] && echo yes >> '${calls('delete-saw-worktree')}'; fi
if [ "$1" = "list" ]; then
  echo '${JSON.stringify({ name: featureProfile, status: 'Running', address: '192.168.106.5' })}'
  echo '${JSON.stringify({ name: 'twb-leftover-000000', status: 'Stopped' })}'
fi
exit 0`)
stub('docker', `if [ "$1" = "--version" ]; then echo "Docker version 0.0.0-stub"; exit 0; fi
echo "$(next_seq)#$PWD|$*" >> '${calls('docker')}'
case " $* " in *" compose "*" ps "*) echo "[]" ;; esac
exit 0`)
stub('code', `echo "$(next_seq)#$*" >> '${calls('code')}'`)
// Windows: Trek finds VS Code's bin\code.cmd on PATH (findOnPath, .cmd only) and runs the install's
// Code.exe, one folder up, as Node on resources\app\out\cli.js with the folder (vscodeLaunch). So the
// stub is such an install: a code.cmd (only read for a cli.js path), node.exe copied as Code.exe
// (ELECTRON_RUN_AS_NODE means nothing to node), and a cli.js that records the folder as the sh stub does.
const vscodeBin = join(work, 'vscode', 'bin')
if (process.platform === 'win32') {
  const install = join(work, 'vscode')
  mkdirSync(vscodeBin, { recursive: true })
  mkdirSync(join(install, 'resources', 'app', 'out'), { recursive: true })
  writeFileSync(join(vscodeBin, 'code.cmd'), '@echo off\r\nrem a smoke stub: Trek runs Code.exe on resources\\app\\out\\cli.js itself\r\n')
  copyFileSync(process.execPath, join(install, 'Code.exe'))
  writeFileSync(
    join(install, 'resources', 'app', 'out', 'cli.js'),
    [
      "const { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')",
      `const lock = ${JSON.stringify(seqLock)}`,
      `const file = ${JSON.stringify(seqFile)}`,
      'const pause = new Int32Array(new SharedArrayBuffer(4))',
      'for (;;) { try { mkdirSync(lock); break } catch { Atomics.wait(pause, 0, 0, 10) } }',
      "let n = 0; try { n = Number(readFileSync(file, 'utf8')) || 0 } catch {}",
      "writeFileSync(file, `${n + 1}\\n`)",
      'rmSync(lock, { recursive: true, force: true })',
      `appendFileSync(${JSON.stringify(calls('code'))}, \`\${n + 1}#\${process.argv.slice(2).join(' ')}\\n\`)`
    ].join('\n')
  )
}
// fixPath reads PATH from the login shell ($SHELL -ilc: .zshrc, or bash's .bash_profile), and so do the server's agents.
writeShellRc(home, `export PATH='${stubs}':"$PATH"\n`)
// The Local server's agent: it reads its input a line at a time, so what is typed into it shows in
// its output: a POSIX tty echoes it anyway, but ConPTY (Windows) echoes only input a program reads.
const agentPids = join(work, 'agent-pids')
const fakeAgent = writeFakeAgent(
  work,
  'fake-agent',
  [
    "import { appendFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    `appendFileSync(${JSON.stringify(agentPids)}, process.pid + '\\n')`,
    "console.log('FAKE_AGENT ready')",
    "createInterface({ input: process.stdin }).on('line', (line) => console.log('GOT:' + line)).on('close', () => process.exit(0))"
  ].join('\n')
)
writeFileSync(join(profile, 'config.json'), JSON.stringify({ repos: [], llm: { providers: { claude: { command: fakeAgent } } } }))

// The upgrade: what a pre-5a Trek left in userData. Its registry knew the feature branch's VM, and
// its stack's `stack.sh up` is still running (a sleep in its own process group, as `up` ran
// detached), with its pid and log in userData/stacks.
const legacyRegistry = { [featureProfile]: { repoPath: repo, branch: 'feature-x', worktreePath: worktree, composeFile: 'docker-compose.yml', createdAt: '2026-11-01T00:00:00.000Z' } }
mkdirSync(join(userData, 'stacks'), { recursive: true })
writeFileSync(join(userData, 'environments.json'), JSON.stringify(legacyRegistry, null, 2))
// It outlives the run (the watchdog's 180 s): only the destroy's Ctrl-C ends it before the cleanup.
const legacyUp = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
legacyUp.unref()
// When it ended, on the stubs' sequence (the exit event can only come after its death, never before).
let legacyUpEndedAt = null
legacyUp.once('exit', () => {
  legacyUpEndedAt = nextSeqSync()
})
writeFileSync(join(userData, 'stacks', 'app-feature-x.pid'), String(legacyUp.pid))
writeFileSync(join(userData, 'stacks', 'app-feature-x.log'), '$ stack.sh up\nstarted by the app before 5a\n')
// 5b: the app's Linear and ElevenLabs keys (main's safeStorage files; `plain:` is how they read where
// encryption is off, and reads the same where it is on) and its voice settings, handed to the Local
// server once. A stub of both services, which the Local server inherits through main's env
// (TREK_SERVER_LINEAR_URL, TREK_SERVER_ELEVENLABS_URL): the hand-over itself asks neither.
const plain = (value) => `plain:${Buffer.from(value, 'utf8').toString('base64')}`
writeFileSync(join(userData, 'linear.json'), JSON.stringify({ apiKey: plain('lin_api_from_app') }))
writeFileSync(join(userData, 'elevenlabs.json'), JSON.stringify({ apiKey: plain('sk_from_app') }))
const legacyVoice = { voiceId: 'v9', modelId: 'eleven_turbo_v2_5', active: false, promptSessions: true }
writeFileSync(join(userData, 'voice-settings.json'), JSON.stringify(legacyVoice))
const serviceRequests = []
const services = createHttpServer((req, res) => {
  serviceRequests.push(`${req.method} ${req.url}`)
  res.writeHead(req.url === '/v1/voices' ? 200 : 404, { 'content-type': 'application/json' })
  res.end(JSON.stringify(req.url === '/v1/voices' ? { voices: [{ voice_id: 'v9', name: 'Nine' }] } : {}))
})
await new Promise((r) => services.listen(0, '127.0.0.1', r))
const servicesUrl = `http://127.0.0.1:${services.address().port}`

// The Local profile's data dir, where the server keeps them from now on (server/src/dataDir.ts).
const localData = join(defaultDataDir(process.platform, { ...homeEnv(home), XDG_DATA_HOME: join(home, '.local', 'share') }, home), 'local-dev')

// Main's dialogs and Reveal, stubbed before its script runs: every message box is recorded with its
// detail, its checkbox and a number from the stubs' shared sequence (for the order against
// stack.sh and colima), and answered with its confirm button (index 1) and the box ticked.
// The delete's confirm writes an untracked file into the worktree as it is shown: the renderer
// read the status poll's "clean" before asking, so only the server's own check at the removal can see it.
const mainStub = join(work, 'main-stub.cjs')
const dirtyOnConfirm = join(worktree, 'scratch.txt')
writeFileSync(
  mainStub,
  `const { dialog, shell } = require('electron')
const fs = require('node:fs')
globalThis.__dialogs = []
globalThis.__revealed = []
const pause = new Int32Array(new SharedArrayBuffer(4))
const nextSeq = () => {
  for (;;) {
    try {
      fs.mkdirSync(${JSON.stringify(seqLock)})
      break
    } catch {
      Atomics.wait(pause, 0, 0, 10)
    }
  }
  let n = 0
  try {
    n = Number(fs.readFileSync(${JSON.stringify(seqFile)}, 'utf8')) || 0
  } catch {}
  fs.writeFileSync(${JSON.stringify(seqFile)}, String(n + 1) + '\\n')
  fs.rmdirSync(${JSON.stringify(seqLock)})
  return n + 1
}
const opts = (args) => args.find((a) => a && typeof a === 'object' && 'message' in a) ?? {}
dialog.showMessageBox = async (...args) => {
  const o = opts(args)
  if (o.message === 'Delete worktree “feature-x”?') fs.writeFileSync(${JSON.stringify(dirtyOnConfirm)}, 'unsaved\\n')
  globalThis.__dialogs.push({ seq: nextSeq(), type: o.type ?? null, message: o.message, detail: o.detail ?? null, checkbox: o.checkboxLabel ?? null })
  return { response: o.type === 'error' ? 0 : 1, checkboxChecked: true }
}
shell.showItemInFolder = (path) => void globalThis.__revealed.push(path)
`
)

const info = () => {
  try {
    return parseLocalInfo(JSON.parse(readFileSync(infoPath, 'utf8')))
  } catch {
    return undefined
  }
}

let app = null
let sdk = null
const pageErrors = []
const watch = (page) => {
  page.on('pageerror', (e) => pageErrors.push(`PAGEERROR: ${String(e)}`))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
}

let exitCode = 1
let finished = false
const finish = async (reason) => {
  if (finished) return
  finished = true
  if (reason) console.error(reason)
  sdk?.close()
  await closeApp(app)
  services.close()
  // Leave no server behind: stop --local in the run's HOME, then SIGKILL whatever local.json names.
  spawnSync(electronPath, [join(root, 'out', 'server', 'trek-server.cjs'), 'stop', '--local', '--local-profile', 'dev'], {
    env: { ...process.env, ...homeEnv(home), XDG_DATA_HOME: join(home, '.local', 'share'), ELECTRON_RUN_AS_NODE: '1' },
    timeout: 15_000
  })
  // Each only when its command line is still the one this run started (a reused pid is left alone).
  const left = info()
  if (left) killIfOurs(left.pid, (command) => isLocalServerCommand(command, 'dev'), 'the Local server')
  killIfOurs(legacyUp.pid, (command) => command === 'sleep 600', "the app's legacy up")
  for (const pid of existsSync(agentPids) ? readFileSync(agentPids, 'utf8').split('\n').map(Number) : []) killIfOurs(pid, (command) => isFakeAgentCommand(command), 'a fake agent')
  spawnSync('git', ['-C', repo, 'worktree', 'prune'])
  rmSync(work, { recursive: true, force: true })
  const failedNames = failedChecks.length ? `: ${failedChecks.join('; ')}` : ''
  console.log(exitCode === 0 ? `LOCAL FEATURES SMOKE PASS (${checks.length} checks)` : `LOCAL FEATURES SMOKE FAIL (${checks.filter((c) => !c).length} of ${checks.length} checks failed${reason ? ', aborted' : ''}${failedNames})`)
  process.exit(exitCode)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(`interrupted (${signal})`))
const watchdog = setTimeout(() => void finish(`watchdog: the run took over ${WATCHDOG_MS} ms`), WATCHDOG_MS)

try {
  // ---- 1. The app, its Local server, and a project on it -----------------------------------------

  const env = {
    ...process.env,
    ...homeEnv(home),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    ...(SMOKE_SHELL ? { SHELL: SMOKE_SHELL } : {}),
    TREK_NO_WINDOW_RESTORE: '1',
    TREK_NO_UPDATE_CHECK: '1',
    TREK_SERVER_LINEAR_URL: `${servicesUrl}/graphql`,
    TREK_SERVER_ELEVENLABS_URL: `${servicesUrl}/v1`
  }
  // Windows: the VS Code stub install's bin, then the stubs, first on PATH (no-ops elsewhere).
  stubsFirstOnPath(env, vscodeBin)
  stubsFirstOnPath(env, stubs)
  delete env.TREK_NO_LOCAL_SERVER
  delete env.TREK_LOCAL_PROFILE
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: ['-r', mainStub, 'out/main/index.js', `--user-data-dir=${userData}`], cwd: root, env })
  app.on('window', watch)
  const win = await app.firstWindow()
  watch(win)
  await win.waitForLoadState('domcontentloaded')
  const local = (await until(() => !!info(), true, 20_000)) && info()
  if (!local) throw new Error(`no local.json; server.log:\n${existsSync(logPath) ? readFileSync(logPath, 'utf8') : '(none)'}`)
  check("main's PATH has the stubs first (fixPath, through the HOME's shell startup file)", await app.evaluate((_electron, sep) => process.env.PATH.split(sep)[0], delimiter), stubs)

  sdk = new ServerConnection({ url: `ws://127.0.0.1:${local.port}`, token: local.token, createSocket: globalSocketFactory, client: 'local-features-smoke' })
  sdk.connect()
  await until(() => sdk.status, 'connected', 5000)
  // Windows: no env or stacks on its server (SERVER_HAS_ENVS).
  check('the Local server says `local`, and runs docker, env and stacks', ['local', 'docker', 'env', 'stacks'].map((c) => sdk.welcome?.capabilities.includes(c)), [true, true, SERVER_HAS_ENVS, SERVER_HAS_ENVS])
  // The app's childEnv keeps TREK_SERVER_GH: the Local server asked smokeGh.mjs's stub, not the real gh (5c-1).
  check("the Local server's gh is the smoke's stub: no prWatch", sdk.welcome?.capabilities.includes('prWatch'), false)
  // The upgrade: the server took the app's files over before it served anything; the app's stay.
  // Compared key-sorted: the take-over writes each entry's own fields in its own order.
  const sortedKeys = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys(v[k])])) : v)
  // The env plugin's registry (plugins E2), taken over at its setup; a Windows server has no env plugin, so none.
  const seededFile = join(localData, 'plugins', 'env', 'environments.json')
  const seeded = existsSync(seededFile) ? JSON.parse(readFileSync(seededFile, 'utf8')) : null
  check("the Local server took over the app's environments registry", sortedKeys(seeded), SERVER_HAS_ENVS ? sortedKeys(legacyRegistry) : null)
  check("and its running stack's pid", existsSync(join(localData, 'stacks', 'app-feature-x.pid')) ? readFileSync(join(localData, 'stacks', 'app-feature-x.pid'), 'utf8') : null, String(legacyUp.pid))
  // Its log is the app's own file (a hard link), so the `up` still running keeps logging where the server reads.
  const inode = (p) => (existsSync(p) ? statSync(p).ino : null)
  check("and its log, the app's own file", [inode(join(localData, 'stacks', 'app-feature-x.log')) !== null, inode(join(localData, 'stacks', 'app-feature-x.log')) === inode(join(userData, 'stacks', 'app-feature-x.log'))], [true, true])
  check("the app's own files are left as they were", JSON.parse(readFileSync(join(userData, 'environments.json'), 'utf8')), legacyRegistry)
  // 5b: the hand-over, through main's own connection, before the window asks anything.
  const handover = join(userData, 'integrations-handover.json')
  check('main handed the Linear and ElevenLabs settings to this Local profile once', await until(() => (existsSync(handover) ? JSON.parse(readFileSync(handover, 'utf8')) : null), { profiles: { 'local-dev': { linear: true, voice: true } }, voiceActive: true }), { profiles: { 'local-dev': { linear: true, voice: true } }, voiceActive: true })
  const serverSecrets = join(profile, 'secrets.json')
  check("the keys are the Local server's now, in its secrets file, owner-only", [existsSync(serverSecrets) ? JSON.parse(readFileSync(serverSecrets, 'utf8')) : null, existsSync(serverSecrets) ? modeOf(serverSecrets) : null], [{ linear: 'lin_api_from_app', elevenlabs: 'sk_from_app' }, mode(0o600)])
  const voiceFile = join(localData, 'plugins', 'voice', 'config.json')
  check("and the voice and model, with Summarize automatically (the voice plugin's config)", existsSync(voiceFile) ? JSON.parse(readFileSync(voiceFile, 'utf8')) : null, { voiceId: 'v9', modelId: 'eleven_turbo_v2_5', promptSessions: true })
  check("Busy stays this app's: an app setting now", (await win.evaluate(() => window.api.appSettings.get())).plugins.voice?.active, false)
  check('the hand-over asked neither Linear nor ElevenLabs', serviceRequests, [])
  check("the app's key files are left as they were", [readFileSync(join(userData, 'linear.json'), 'utf8').includes(plain('lin_api_from_app')), JSON.parse(readFileSync(join(userData, 'voice-settings.json'), 'utf8'))], [true, legacyVoice])
  await sdk.request('server.addRepo', { path: repo })
  const { projectId } = await sdk.request('project.create', { name: 'features', repositories: [{ path: repo }] })
  const topic = `project:${projectId}`
  const project = async () => {
    const { snapshot } = await sdk.request('sub.subscribe', { topic })
    await sdk.request('sub.unsubscribe', { topic })
    return snapshot
  }
  const repoId = (await project()).repositories[0].id
  await sdk.request('worktree.create', { projectId, repoId, branch: 'feature-x', createBranch: true })
  check('the worktree is where the window will look for it', (await project()).repositories[0].worktrees.map((w) => w.path).sort(), [repo, worktree])
  // The stack has run once: its state dir makes `created` true, so Delete offers to destroy it.
  mkdirSync(join(worktree, '.trek', 'stack'), { recursive: true })

  // ---- 2. The Local window: main's row ------------------------------------------------------------

  await win.evaluate(async (projectId) => {
    const { opened } = await window.api.openServerProject('local', projectId, 'features', 'Local')
    if (opened) window.__store.getState().setServerWindow({ serverEntryId: 'local', projectId })
  }, projectId)
  const rows = win.locator('.server-window .wt-row')
  await until(() => rows.count(), 2)
  check("the window's features: the machine-local ones, the server's skills, Move (5d) and Promote (5e)", await until(() => win.evaluate(() => {
    const f = window.__features()
    return [f.docker, f.stacks, f.skills, f.reveal, f.openInEditor, f.bot, f.promote, f.moveWorktree]
  }), [true, SERVER_HAS_ENVS, true, true, true, false, true, true]), [true, SERVER_HAS_ENVS, true, true, true, false, true, true])
  check('its sidebar says Busy (the handed-over key, this app\'s setting)', await until(() => win.locator('.voice-toggle').textContent().catch(() => null), 'Busy'), 'Busy')
  const detail = win.locator('.server-window .detail')
  // Docker, Env and Stack sit behind the Run button when a worktree has two or more of them.
  const openRun = async () => {
    if ((await detail.locator('.run-btn').count()) && !(await detail.locator('.run-menu:not(.closed)').count())) await detail.locator('.run-btn').click()
  }
  // The detail re-renders just after a worktree is selected, which closes an open Run menu: open it again and retry.
  const runClick = async (target) => {
    for (let attempt = 0; ; attempt++) {
      await openRun()
      try {
        await target.click({ timeout: 3000 })
        return
      } catch (err) {
        if (attempt >= 5) throw err
      }
    }
  }
  const mainRow = rows.filter({ hasNotText: 'feature-x' })
  await mainRow.click()
  await detail.locator('.detail-path', { hasText: repo }).waitFor({ timeout: 10_000 })
  const actions = detail.locator('.detail-actions')
  // Open in VS Code and Reveal live in the overflow menu, not the header.
  const menuItem = async (name) => {
    await actions.locator('button[title="Worktree actions"]').click()
    return detail.locator('.detail-menu .detail-menu-item', { has: win.locator('.detail-menu-name', { hasText: name }) })
  }
  check("main's header has no Open in VS Code or Reveal button", await actions.locator('button', { hasText: /VS Code|Reveal/ }).count(), 0)
  const vscodeItem = await menuItem('Open in VS Code')
  await vscodeItem.waitFor({ timeout: 10_000 })
  check("main's menu has Open in VS Code and Reveal in Finder", [await vscodeItem.count(), await detail.locator('.detail-menu .detail-menu-name', { hasText: 'Reveal in Finder' }).count()], [1, 1])
  await vscodeItem.click()
  check('Open in VS Code runs `code` on the repository', await until(() => callsOf('code'), [repo]), [repo])
  await (await menuItem('Reveal in Finder')).click()
  check('Reveal shows the repository in Finder', await until(() => app.evaluate(() => globalThis.__revealed), [repo]), [repo])
  const tabs = () => detail.locator('.session-row .panel-btn').evaluateAll((els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()))
  // The repository has docker/stack/stack.sh too, so main has a Stack tab (once its status is read).
  const mainTabs = ['Changes', 'Notes', 'History', 'Docker ▾', 'Stack']
  // Windows: Docker, the environments and the stacks are W3 (NO_ENVS); Open in VS Code and Reveal above are tested there.
  if (SERVER_HAS_ENVS) {
    check("main's tabs: Docker and Stack", await until(() => tabs(), mainTabs), mainTabs)
    await runClick(detail.locator('.docker-menu-trigger'))
    await win.locator('.docker-menu .skill-menu-item', { hasText: 'compose up -d' }).first().click()
    check('the Docker menu runs docker compose in the repository', await until(() => callsOf('docker').filter((c) => c.includes('|compose')), [`${repo}|compose up -d`]), [`${repo}|compose up -d`])
  } else {
    console.log(`SKIP main's tabs: Docker and Stack (${NO_ENVS})`)
    console.log(`SKIP the Docker menu runs docker compose in the repository (${NO_ENVS})`)
  }

  // ---- 3. Settings: Linear and the environments, saved on the server ------------------------------

  await win.locator('.server-window .sidebar button[title="App settings"]').click()
  const settings = win.locator('.server-window .settings-panel')
  await settings.waitFor({ timeout: 5000 })
  await openSettingsTab(settings, 'Plugins')
  // The Plugins tab lists the plugins by name (the agent plugins first, plugins A2); only the selected
  // one has its section: Voice's, picked.
  await openPlugin(settings, 'voice')
  const headings = await settings.locator('h3').allTextContents()
  const pluginNames = await settings.locator('.plugins-row-name').allTextContents()
  const tabNames = await settings.locator('.settings-tab').allTextContents()
  // A row alone does not say the plugin runs here (an off or unavailable one has a row too): its switch does.
  const linearOn = await settings.locator('[data-plugin="linear"] input.plugin-switch').isChecked()
  // Servers since worker servers 1b: the project's worker servers (the Local server lists `worker`).
  check('Settings show Linear (on), Voice summaries, Environments and Servers', [pluginNames.includes('Linear') && linearOn, pluginNames.includes('Voice summaries'), tabNames.includes('Environments'), tabNames.includes('Servers')], [true, true, SERVER_HAS_ENVS, true])
  check("its Voice section lists the handed-over key's voices, from the server", await until(() => settings.locator('.settings-row', { hasText: /^Voice/ }).locator('select option').allTextContents().catch(() => []), ['Nine']), ['Nine'])
  if (SERVER_HAS_ENVS) {
    await openSettingsTab(settings, 'Environments')
    await settings.locator('label.settings-row', { hasText: 'Per-worktree Docker environments' }).locator('input').click()
    check('the environments switch is saved on the server', await until(async () => (await project()).repositories[0].environments ?? null, { enabled: true }), { enabled: true })
    // The poll is the env plugin's (plugins E3): it lists only once the tool check passed; what it
    // listed shows as the orphan below and the feature row's badge (section 4).
    check('the environments poll runs: the tool check passed and colima list ran', await until(() => callsOf('colima').some((c) => c.startsWith('list')), true), true)
    // The VM the app's registry knew is the server's now: only the crash leftover is an orphan.
    check('only the VM no registry knows is an orphan in Settings', await until(() => settings.locator('.env-orphan-row').allTextContents(), ['twb-leftover-000000Delete']), ['twb-leftover-000000Delete'])
  } else {
    for (const name of ['the environments switch is saved on the server', 'the environments poll runs: the tool check passed and colima list ran', 'only the VM no registry knows is an orphan in Settings']) console.log(`SKIP ${name} (${NO_ENVS})`)
  }
  await win.locator('.server-window .sidebar button[title="App settings"]').click()

  // ---- 4. The feature row ---------------------------------------------------------------------------

  const featureRow = rows.filter({ hasText: 'feature-x' })
  if (SERVER_HAS_ENVS) check("the feature row has a running env badge, main's row none", [await until(() => featureRow.locator('.mini-chip.env.running').count(), 1), await mainRow.locator('.mini-chip.env').count()], [1, 0])
  else console.log(`SKIP the feature row has a running env badge, main's row none (${NO_ENVS})`)
  await featureRow.click()
  await detail.locator('.detail-path', { hasText: worktree }).waitFor({ timeout: 10_000 })
  if (SERVER_HAS_ENVS) {
    check('its tabs: Env and Stack, no Docker', await until(() => tabs(), ['Changes', 'Notes', 'History', 'Env', 'Stack']), ['Changes', 'Notes', 'History', 'Env', 'Stack'])
    check("its header's env chip shows the VM", (await detail.locator('.chip-env').first().innerText()).trim(), 'Env · 192.168.106.5')
  } else {
    console.log(`SKIP its tabs: Env and Stack, no Docker (${NO_ENVS})`)
    console.log(`SKIP its header's env chip shows the VM (${NO_ENVS})`)
  }
  await (await menuItem('Open in VS Code')).click()
  check('Open in VS Code runs `code` on the worktree', await until(() => callsOf('code').at(-1), worktree), worktree)

  if (SERVER_HAS_ENVS) {
    await runClick(detail.locator('.panel-btn', { hasText: 'Env' }))
    // The Stack panel shares the class; only the open one is visible.
    const envPanel = detail.locator('.env-panel:visible')
    await envPanel.waitFor({ timeout: 5000 })
    check("the Env panel names the branch's VM, running", [(await envPanel.locator('.env-header .docker-name').innerText()).trim(), (await envPanel.locator('.env-header .docker-meta').innerText()).includes('Running')], [featureProfile, true])
    await envPanel.locator('.env-vars-toggle').click()
    await envPanel.locator('.env-vars-editor').fill('FOO=bar')
    check('typed variables are a draft until blur', ((await project()).repositories[0].branchData['feature-x'] ?? {}).env ?? null, null)
    await envPanel.locator('.env-vars-toggle').click()
    check('and saved on the server on blur', await until(async () => ((await project()).repositories[0].branchData['feature-x'] ?? {}).env ?? null, 'FOO=bar'), 'FOO=bar')

    await runClick(detail.locator('.panel-btn', { hasText: 'Stack' }))
    check("the Stack panel reads the worktree's stack", await until(() => detail.locator('.env-panel:visible', { hasText: 'trek-app-feature-x' }).count(), 1), 1)
    // The app's `up`, by the pid file the server took over: still starting, with its log.
    check("the app's running up counts, and its log shows", [await until(() => detail.locator('.env-panel:visible .docker-meta').first().innerText(), 'Starting…'), await until(() => detail.locator('.env-panel:visible .docker-log').innerText().then((t) => t.includes('started by the app before 5a'), () => false), true)], ['Starting…', true])
  } else {
    for (const name of ["the Env panel names the branch's VM, running", 'typed variables are a draft until blur', 'and saved on the server on blur', "the Stack panel reads the worktree's stack", "the app's running up counts, and its log shows"]) console.log(`SKIP ${name} (${NO_ENVS})`)
  }

  // ---- 5. A skill, typed into the server's pty ------------------------------------------------------

  // Closes the Stack panel opened above (none on Windows).
  if (SERVER_HAS_ENVS) await runClick(detail.locator('.panel-btn', { hasText: 'Stack' }))
  await detail.locator('.no-session button', { hasText: 'Start session' }).click()
  const tab = detail.locator('.session-tab').first()
  await tab.waitFor({ timeout: 10_000 })
  const session = await first(async () => {
    const wt = (await project()).repositories[0].worktrees.find((w) => w.path === worktree)
    return wt?.sessions[0]?.ptyId ? { id: wt.sessions[0].id, ptyId: wt.sessions[0].ptyId } : null
  })
  if (!session) throw new Error('the session never got a pty on the server')
  let text = ''
  await new PtyStream(sdk).attach(session.ptyId, { onData: (d) => { text += d }, onExit: () => {}, onReset: () => {}, onError: () => {} })
  check('the session runs the fake agent', await until(() => text.includes('FAKE_AGENT ready'), true), true)
  await tab.locator('.skill-menu-trigger').click()
  const skillItem = win.locator('.skill-menu .skill-menu-item', { hasText: 'smoke-skill' })
  await skillItem.waitFor({ timeout: 5000 })
  check("the skill menu lists the worktree's skill", await win.locator('.skill-menu').innerText().then((t) => t.includes('A skill from the worktree')), true)
  await skillItem.click()
  check("running it types /smoke-skill into the session's pty on the server", await until(() => text.includes('/smoke-skill'), true), true)

  // ---- 6. Delete the worktree: the stack and the VM go first ----------------------------------------

  await actions.locator('.btn-icon').click()
  await detail.locator('.detail-menu-item', { hasText: 'Delete worktree…' }).click()
  // With a plan (the stack and the VM), the window's own confirm (plugins E3): a box per item. Without
  // one (Windows: neither), the native confirm, whose stub writes scratch.txt as it shows.
  let promptDetail = null
  if (SERVER_HAS_ENVS) {
    const prompt = win.locator('.teardown-prompt')
    await prompt.waitFor({ timeout: 10_000 })
    promptDetail = await prompt.locator('.teardown-detail').innerText()
    const boxes = await prompt.locator('.teardown-items li .teardown-item').evaluateAll((els) => els.map((e) => [e.textContent.trim(), e.querySelector('input').checked]))
    check('the confirm offers the stack and the VM, a box each, both ticked', [boxes.length, boxes.some(([t, on]) => /Colima VM “twb-feature-x-[0-9a-f]{6}”/.test(t) && on), boxes.some(([t, on]) => t.startsWith('Tear down the dev stack “trek-') && on)], [2, true, true])
    // What the native confirm's stub did as it showed: the file comes after the window read the status.
    writeFileSync(dirtyOnConfirm, 'unsaved\n')
    await prompt.locator('button.primary').click()
  } else {
    console.log(`SKIP the confirm offers the stack and the VM, a box each, both ticked (${NO_ENVS})`)
  }
  check('the worktree is removed on the server', await until(async () => (await project()).repositories[0].worktrees.length, 1, 30_000), 1)
  const dialogs = await app.evaluate(() => globalThis.__dialogs)
  const asked = dialogs.find((d) => d.message === 'Delete worktree “feature-x”?')
  check('the confirm was built on a clean status (the file came after)', (promptDetail ?? asked?.detail ?? '').includes('Uncommitted changes will block the deletion.'), true)
  const discard = dialogs.find((d) => d.message === '“feature-x” has uncommitted changes.')
  if (SERVER_HAS_ENVS) {
    check('stack.sh destroy ran in the worktree', callsOf('stack').filter((c) => c.endsWith('|destroy')), [`${worktree}|destroy`])
    check("colima delete ran on the branch's VM", callsOf('colima').filter((c) => c.startsWith('delete')), [`delete ${featureProfile} --force`])
  } else {
    for (const name of ['stack.sh destroy ran in the worktree', "colima delete ran on the branch's VM"]) console.log(`SKIP ${name} (${NO_ENVS})`)
  }
  check('the worktree directory is gone', existsSync(worktree), false)
  const stackAt = seqOf('stack', (c) => c.endsWith('|destroy'))
  if (SERVER_HAS_ENVS) {
    const colimaAt = seqOf('colima', (c) => c.startsWith('delete'))
    check('in order: the stack, then the VM (seq)', stackAt !== null && colimaAt !== null && stackAt < colimaAt, true)
    // The server refuses the unforced removal for the file that appeared (before it tears anything
    // down), the window asks, then forces with the same items. Only the order tells this apart from
    // asking afterwards. The in-window confirm (plugins E3) has no seq: it came first, as the delete waited on it.
    check(
      'a fresh dirty check asks before the stack and the VM go (seq)',
      [discard !== undefined, discard !== undefined && stackAt !== null && colimaAt !== null && discard.seq < stackAt && discard.seq < colimaAt],
      [true, true]
    )
    check("then the server's removal: the worktree was still there when the VM went", existsSync(calls('delete-saw-worktree')), true)
    // Ctrl-C'd by the destroy (its process group), and dead before stack.sh destroy ran (seq).
    await until(() => legacyUp.signalCode, 'SIGINT', 5000)
    check(
      "the destroy Ctrl-C'd the app's running up before stack.sh destroy (seq)",
      [alive(legacyUp.pid), legacyUp.signalCode, legacyUpEndedAt !== null && stackAt !== null && legacyUpEndedAt < stackAt],
      [false, 'SIGINT', true]
    )
  } else {
    // The stack and the VM do not exist there; a fresh dirty check still asks after the first confirm.
    console.log(`SKIP in order: the stack, then the VM (seq) (${NO_ENVS})`)
    check('a fresh dirty check asks after the first confirm (seq)', [discard !== undefined, asked !== undefined && discard !== undefined && asked.seq < discard.seq], [true, true])
    console.log(`SKIP then the server's removal: the worktree was still there when the VM went (${NO_ENVS})`)
    console.log(`SKIP the destroy Ctrl-C'd the app's running up before stack.sh destroy (seq) (${NO_ENVS})`)
  }
  const errorBoxes = (await app.evaluate(() => globalThis.__dialogs)).filter((d) => d.type === 'error')
  check('no error dialogs', errorBoxes, [])

  check('no console or page errors', pageErrors, [])
  exitCode = failedChecks.length ? 1 : 0
} catch (err) {
  console.error(err)
  if (existsSync(logPath)) console.error(`server.log:\n${readFileSync(logPath, 'utf8').slice(-4000)}`)
} finally {
  clearTimeout(watchdog)
  await finish()
}
