// The sim plugin's MCP tools (iOS Simulator S4): an agent session sees and drives its worktree's simulator. The MCP
// token is per project, so every tool takes the session's terminalId ($TREK_TERMINAL_ID) and acts on that session's
// worktree's device (its own simulator, else the repository's); a Global session has no worktree and is refused.
// Coordinates are device points, the space sim_describe_ui's frames and a default-size sim_screenshot are in. Taps and
// swipes share the person's input queue (agentInput.ts): one finger per device, first come.
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { isInside, mcpContent, pluginError, type PluginMcpTool, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { MAX_TEXT } from '../shared/input.ts'
import type { AgentInput } from './agentInput.ts'
import { viaHelper, type Devices, type SimDevice, type WorktreeDeviceAnswer } from './devices.ts'
import { bootDevice } from './handlers.ts'
import type { Helper } from './helper.ts'

export const GLOBAL_REFUSED = "The Global session has no worktree; the simulator tools act on a worktree's simulator"
export const NOT_BOOTED = "The simulator isn't booted; call sim_boot"
export const STILL_BOOTING = 'The simulator is still booting; try again in a moment'
export const NO_FILE_URLS = "file:// URLs aren't opened; use https:// or an app scheme"
/** describeUi right after a boot waits for accessibility (up to ~18 s on a device) */
const DESCRIBE_TIMEOUT_MS = 30_000
const BUTTON_NAMES = ['home', 'lock', 'siri', 'volumeUp', 'volumeDown', 'shake'] as const
const IDENTIFIER = /^[A-Za-z0-9._-]{1,255}$/
const SWIPE_MS = { min: 50, max: 3000, default: 300 }
const LOG_SECONDS = { min: 1, max: 300, default: 60 }
const LOG_LINES = { min: 1, max: 1000, default: 100 }
const MAX_LABEL_LIST = 10

export const SIM_MCP_INSTRUCTIONS =
  "The sim_* tools see and drive this worktree's iOS simulator (pass your $TREK_TERMINAL_ID): sim_screenshot and " +
  'sim_describe_ui to look (coordinates are points), sim_tap/sim_swipe/sim_type/sim_press to act, sim_install_app and ' +
  'sim_launch_app for your build; TREK_SIM_UDID is the device for xcodebuild/simctl.'

export const SIM_TOOL_NAMES = [
  'sim_device', 'sim_boot', 'sim_shutdown', 'sim_use_own_device', 'sim_screenshot', 'sim_describe_ui', 'sim_tap',
  'sim_swipe', 'sim_type', 'sim_press', 'sim_open_url', 'sim_install_app', 'sim_launch_app', 'sim_logs'
]

const TERMINAL = { type: 'string', description: 'Your session id: $TREK_TERMINAL_ID' }
const POINT = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false }
const schema = (properties: Record<string, unknown> = {}, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties: { terminalId: TERMINAL, ...properties },
  required: ['terminalId', ...required],
  additionalProperties: false
})
const PASS_ID = ' Pass your $TREK_TERMINAL_ID as terminalId.'

interface Element { role?: unknown; label?: unknown; value?: unknown; frame?: { x: number; y: number; width: number; height: number } }

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const wholeIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
const fmt = (n: number): string => String(Math.round(n * 10) / 10)

/** trek-sim's errors as an agent can act on them; the plugin's own (already coded) pass through */
async function sim<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    const message = err instanceof Error ? err.message : String(err)
    if (code === 'BAD_STATE') {
      if (/still booting/i.test(message)) throw pluginError('CONFLICT', STILL_BOOTING, { reason: 'booting' })
      if (/not booted/i.test(message)) throw pluginError('CONFLICT', NOT_BOOTED, { reason: 'not-booted' })
      throw pluginError('CONFLICT', message, { reason: 'bad-state' })
    }
    // The input op answers NOT_FOUND "no booted device" for a device that left booted
    if (code === 'NOT_FOUND' && /not booted|no booted/i.test(message)) throw pluginError('CONFLICT', NOT_BOOTED, { reason: 'not-booted' })
    if (code === 'UNAVAILABLE' || code === 'TIMEOUT' || code === 'FAILED') throw pluginError('TOOL_ERROR', message)
    throw err
  }
}

/** What sim_device answers for a device */
const tenth = (n: unknown): unknown => (isNumber(n) ? Math.round(n * 10) / 10 : n)
/** describeUi's answer, smaller for an agent's context: empty values left out, frames to 0.1 point */
function compactUi(ui: any): Record<string, unknown> {
  const elements = (Array.isArray(ui?.elements) ? ui.elements : []).map((e: Element) => {
    const f = e?.frame
    return {
      role: e?.role,
      ...(typeof e?.label === 'string' && e.label.trim() === '' ? {} : { label: e?.label }),
      ...(e?.value === undefined || e?.value === null || e?.value === '' ? {} : { value: e.value }),
      ...(f ? { frame: { x: tenth(f.x), y: tenth(f.y), width: tenth(f.width), height: tenth(f.height) } } : {})
    }
  })
  return { width: ui?.width, height: ui?.height, elements, ...(ui?.truncated ? { truncated: true } : {}) }
}

const deviceView = (device: SimDevice, own: boolean) => ({ udid: device.udid, name: device.name, runtime: device.runtime, deviceType: device.deviceType, state: device.state, own })
const answerView = (a: WorktreeDeviceAnswer) => (a.device ? deviceView(a.device, a.own) : { udid: null, problem: a.ownProblem ?? 'No simulator is chosen for this repository' })

export function simTools(deps: {
  host: Pick<ServerPluginHost, 'session' | 'worktree'>
  helper: Pick<Helper, 'request'>
  devices: Pick<Devices, 'forWorktree' | 'ensureRoom' | 'setOwn' | 'touch' | 'agentInput'>
  agent: AgentInput
}): PluginMcpTool[] {
  const { host, helper, devices, agent } = deps

  /** The caller's worktree (never the Global session's) */
  const worktreeOf = (projectId: string, args: Record<string, unknown>): string => {
    const { worktreeId } = host.session(projectId, args.terminalId)
    if (!worktreeId) throw pluginError('BAD_REQUEST', GLOBAL_REFUSED)
    return worktreeId
  }
  /** The caller's worktree and device; an agent's use counts as use for the boot limit's least recently used */
  const target = async (projectId: string, args: Record<string, unknown>) => {
    const worktreeId = worktreeOf(projectId, args)
    const found = await devices.forWorktree(projectId, worktreeId)
    devices.touch(found.device.udid)
    return { worktreeId, ...found }
  }
  /** The caller's device, booted */
  const booted = async (projectId: string, args: Record<string, unknown>) => {
    const t = await target(projectId, args)
    if (t.device.state !== 'booted') throw pluginError('CONFLICT', NOT_BOOTED, { reason: 'not-booted' })
    return t
  }
  const request = (op: string, params: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<any> =>
    sim(() => (helper.request as (op: string, params: Record<string, unknown>, opts?: { timeoutMs?: number }) => Promise<unknown>)(op, params, opts))

  const tool = (name: string, description: string, inputSchema: Record<string, unknown>, call: PluginMcpTool['call']): PluginMcpTool => ({
    definition: { name, description: description + PASS_ID, inputSchema },
    call
  })

  return [
    tool('sim_device', "Your worktree's iOS simulator: {udid, name, runtime, deviceType, state, own}, or {udid: null, problem} when there is none.", schema(),
      async (args, ctx) => {
        const worktreeId = worktreeOf(ctx.projectId, args)
        try {
          const { device, own } = await devices.forWorktree(ctx.projectId, worktreeId)
          devices.touch(device.udid)
          return deviceView(device, own)
        } catch (err) {
          if ((err as { details?: { reason?: string } }).details?.reason === 'no-device') return { udid: null, problem: (err as Error).message }
          throw err
        }
      }),
    tool('sim_boot', "Boots your worktree's simulator (it shows in the Simulator column); {udid, state}. Booting an own simulator past the server's boot limit shuts down another worktree's own simulator first (one nobody is using, else the least recently used).", schema(),
      async (args, ctx) => {
        const { device } = await target(ctx.projectId, args)
        await sim(() => bootDevice(helper, devices, device.udid))
        return { udid: device.udid, state: 'booted' }
      }),
    tool('sim_shutdown', "Shuts your worktree's simulator down; {udid, state}.", schema(),
      async (args, ctx) => {
        const { device } = await target(ctx.projectId, args)
        await sim(() => viaHelper(() => helper.request('shutdown', { udid: device.udid })))
        return { udid: device.udid, state: 'shutdown' }
      }),
    tool('sim_use_own_device', "own: true gives your worktree its own simulator (a fresh device like the repository's); false deletes it and goes back to the repository's. Answers as sim_device.",
      schema({ own: { type: 'boolean' } }, ['own']),
      async (args, ctx) => answerView(await devices.setOwn(ctx.projectId, worktreeOf(ctx.projectId, args), args.own))),
    tool('sim_screenshot', 'A PNG of the screen and its sizes {width, height, pointWidth, pointHeight}. At the default size a pixel is a point, so you can tap what you see at its pixel position; maxWidth (64–4096) scales it down. Take a new one after rotating.',
      schema({ maxWidth: { type: 'integer', minimum: 64, maximum: 4096 } }),
      async (args, ctx) => {
        if (args.maxWidth !== undefined && !wholeIn(args.maxWidth, 64, 4096)) throw pluginError('BAD_REQUEST', 'maxWidth must be a whole number from 64 to 4096')
        const { device } = await booted(ctx.projectId, args)
        const points = await request('screenInfo', { udid: device.udid })
        const shot = await request('screenshot', { udid: device.udid, ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}) })
        if (typeof shot?.png !== 'string' || !isNumber(shot.width) || !isNumber(shot.height)) throw pluginError('TOOL_ERROR', 'trek-sim sent a bad screenshot')
        return mcpContent([
          { type: 'image', data: shot.png, mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify({ width: shot.width, height: shot.height, pointWidth: points?.width, pointHeight: points?.height }) }
        ])
      }),
    tool('sim_describe_ui', "The screen's accessibility elements, flattened, as compact JSON: {width, height, elements: [{role, label, value?, frame: {x, y, width, height}}], truncated?} in points (at most 1000; empty values left out). The first call after sim_boot can take ~20 s.",
      schema(),
      async (args, ctx) => {
        const { device } = await booted(ctx.projectId, args)
        const ui = await request('describeUi', { udid: device.udid }, { timeoutMs: DESCRIBE_TIMEOUT_MS })
        return mcpContent([{ type: 'text', text: JSON.stringify(compactUi(ui)) }])
      }),
    tool('sim_tap', 'Taps at {x, y} in points, or the element whose accessibility label is exactly `label` (its frame\'s centre); answers the point tapped. Refused while the person is touching the simulator.',
      schema({ x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' } }),
      async (args, ctx) => {
        const byLabel = args.label !== undefined
        const byPoint = args.x !== undefined || args.y !== undefined
        if (byLabel === byPoint || (byLabel && (typeof args.label !== 'string' || !args.label))) throw pluginError('BAD_REQUEST', 'Give x and y, or label')
        const { device } = await booted(ctx.projectId, args)
        let x = args.x, y = args.y
        if (byLabel) ({ x, y } = await labelled(device.udid, args.label as string))
        devices.agentInput(device.udid)
        await sim(() => agent.tap(ctx.projectId, device.udid, x, y))
        return { x, y }
      }),
    tool('sim_swipe', `Swipes from {x, y} to {x, y} (points) over durationMs (${SWIPE_MS.min}–${SWIPE_MS.max}, default ${SWIPE_MS.default}). Refused while the person is touching the simulator.`,
      schema({ from: POINT, to: POINT, durationMs: { type: 'integer', minimum: SWIPE_MS.min, maximum: SWIPE_MS.max } }, ['from', 'to']),
      async (args, ctx) => {
        const ms = args.durationMs ?? SWIPE_MS.default
        if (!wholeIn(ms, SWIPE_MS.min, SWIPE_MS.max)) throw pluginError('BAD_REQUEST', `durationMs must be a whole number from ${SWIPE_MS.min} to ${SWIPE_MS.max}`)
        const { device } = await booted(ctx.projectId, args)
        devices.agentInput(device.udid)
        await sim(() => agent.swipe(ctx.projectId, device.udid, args.from, args.to, ms))
        return {}
      }),
    tool('sim_type', `Types text into the focused field (at most ${MAX_TEXT} UTF-16 units); {skipped: n} when some characters can't be typed on the keyboard layout.`,
      schema({ text: { type: 'string', minLength: 1, maxLength: MAX_TEXT, description: `At most ${MAX_TEXT} UTF-16 units (the server checks; JSON Schema counts code points)` } }, ['text']),
      async (args, ctx) => {
        const { device } = await booted(ctx.projectId, args)
        devices.agentInput(device.udid)
        const reply = (await sim(() => agent.type(device.udid, args.text))) as { skipped?: unknown } | null
        return isNumber(reply?.skipped) && reply.skipped > 0 ? { skipped: reply.skipped } : {}
      }),
    tool('sim_press', `Presses a hardware button: ${BUTTON_NAMES.join(', ')}.`,
      schema({ button: { type: 'string', enum: [...BUTTON_NAMES] } }, ['button']),
      async (args, ctx) => {
        if (!(BUTTON_NAMES as readonly unknown[]).includes(args.button)) throw pluginError('BAD_REQUEST', `button must be one of ${BUTTON_NAMES.join(', ')}`)
        const { device } = await booted(ctx.projectId, args)
        devices.agentInput(device.udid)
        await sim(() => agent.press(device.udid, args.button))
        return {}
      }),
    tool('sim_open_url', "Opens a URL on the simulator: a web page in Safari, or a deep link in its app (myapp://…).",
      schema({ url: { type: 'string' } }, ['url']),
      async (args, ctx) => {
        if (typeof args.url !== 'string' || !URL.canParse(args.url)) throw pluginError('BAD_REQUEST', 'url must be an absolute URL (https://…, or an app scheme like myapp://…)')
        const url = new URL(args.url)
        if (url.protocol === 'file:') throw pluginError('BAD_REQUEST', NO_FILE_URLS)
        const { device } = await booted(ctx.projectId, args)
        // As parsed: what was checked is what opens
        await request('openUrl', { udid: device.udid, url: url.href })
        return {}
      }),
    tool('sim_install_app', 'Installs a simulator build (a .app directory inside your worktree, absolute or relative to it, e.g. from xcodebuild -derivedDataPath build); {bundleId}.',
      schema({ path: { type: 'string' } }, ['path']),
      async (args, ctx) => {
        if (typeof args.path !== 'string' || !args.path) throw pluginError('BAD_REQUEST', 'path is required')
        const { device, worktreeId } = await booted(ctx.projectId, args)
        const app = await appInWorktree(ctx.projectId, worktreeId, args.path)
        return request('install', { udid: device.udid, path: app })
      }),
    tool('sim_launch_app', 'Launches an installed app by bundle id (relaunch: true kills it first if it is running); {pid}.',
      schema({ bundleId: { type: 'string' }, relaunch: { type: 'boolean' } }, ['bundleId']),
      async (args, ctx) => {
        if (typeof args.bundleId !== 'string' || !IDENTIFIER.test(args.bundleId)) throw pluginError('BAD_REQUEST', "bundleId must be letters, digits, '.', '_' or '-'")
        if (args.relaunch !== undefined && typeof args.relaunch !== 'boolean') throw pluginError('BAD_REQUEST', 'relaunch must be true or false')
        const { device } = await booted(ctx.projectId, args)
        return request('launch', { udid: device.udid, bundleId: args.bundleId, ...(args.relaunch !== undefined ? { relaunch: args.relaunch } : {}) })
      }),
    tool('sim_logs', `The device log's last lines (default ${LOG_LINES.default}, up to ${LOG_LINES.max}) over the last seconds (default ${LOG_SECONDS.default}, up to ${LOG_SECONDS.max}): {text, truncated}. Filter by process (an exact process name) or bundleId (an installed app's): a filter is much faster than the whole log. Answers the facts as JSON, then the lines as plain text; ask for only as many lines as you need (every line costs context).`,
      schema({
        lines: { type: 'integer', minimum: LOG_LINES.min, maximum: LOG_LINES.max },
        seconds: { type: 'integer', minimum: LOG_SECONDS.min, maximum: LOG_SECONDS.max },
        process: { type: 'string' },
        bundleId: { type: 'string' }
      }),
      async (args, ctx) => {
        const lines = args.lines ?? LOG_LINES.default
        const seconds = args.seconds ?? LOG_SECONDS.default
        if (!wholeIn(lines, LOG_LINES.min, LOG_LINES.max)) throw pluginError('BAD_REQUEST', `lines must be a whole number from ${LOG_LINES.min} to ${LOG_LINES.max}`)
        if (!wholeIn(seconds, LOG_SECONDS.min, LOG_SECONDS.max)) throw pluginError('BAD_REQUEST', `seconds must be a whole number from ${LOG_SECONDS.min} to ${LOG_SECONDS.max}`)
        for (const key of ['process', 'bundleId'] as const) {
          if (args[key] !== undefined && (typeof args[key] !== 'string' || !IDENTIFIER.test(args[key] as string))) {
            throw pluginError('BAD_REQUEST', `${key} must be letters, digits, '.', '_' or '-'`)
          }
        }
        if (args.process !== undefined && args.bundleId !== undefined) throw pluginError('BAD_REQUEST', 'Give process or bundleId, not both')
        const { device } = await booted(ctx.projectId, args)
        const out = await request('logs', {
          udid: device.udid, seconds, lines,
          ...(args.process !== undefined ? { process: args.process } : {}),
          ...(args.bundleId !== undefined ? { bundleId: args.bundleId } : {})
        })
        if (typeof out?.text !== 'string') throw pluginError('TOOL_ERROR', 'trek-sim sent a bad log')
        return mcpContent([
          { type: 'text', text: JSON.stringify({ truncated: out.truncated === true, ...(out.timedOut ? { timedOut: true } : {}) }) },
          { type: 'text', text: out.text }
        ])
      })
  ]

  /** The centre of the one element labelled `label` exactly; else an error naming what there is */
  async function labelled(udid: string, label: string): Promise<{ x: number; y: number }> {
    const ui = await request('describeUi', { udid }, { timeoutMs: DESCRIBE_TIMEOUT_MS })
    const elements = (Array.isArray(ui?.elements) ? ui.elements : []) as Element[]
    const shown = elements.filter((e): e is Element & { label: string; frame: NonNullable<Element['frame']> } =>
      typeof e?.label === 'string' && !!e.frame && isNumber(e.frame.x) && isNumber(e.frame.y) && e.frame.width > 0 && e.frame.height > 0)
    const exact = shown.filter((e) => e.label === label)
    if (exact.length === 1) {
      const f = exact[0].frame
      return { x: f.x + f.width / 2, y: f.y + f.height / 2 }
    }
    if (exact.length > 1) {
      const list = exact.slice(0, MAX_LABEL_LIST).map((e) => `${String(e.role ?? 'Element')} at (${fmt(e.frame.x)}, ${fmt(e.frame.y)}) ${fmt(e.frame.width)}×${fmt(e.frame.height)}`)
      throw pluginError('CONFLICT', `${exact.length} elements are labelled “${label}”; tap one by point: ${list.join('; ')}`)
    }
    const needle = label.toLowerCase()
    const near = [...new Set(shown.map((e) => e.label.trim()).filter((l) => l && l.toLowerCase().includes(needle)))].slice(0, MAX_LABEL_LIST)
    throw pluginError('NOT_FOUND', `No element is labelled “${label}”${near.length ? `; similar: ${near.map((l) => `“${l}”`).join(', ')}` : ''}. sim_describe_ui lists them all.`)
  }

  /** `path` (absolute, or relative to the worktree) resolved: a .app directory inside the worktree, else PATH_DENIED */
  async function appInWorktree(projectId: string, worktreeId: string, path: string): Promise<string> {
    const wt = host.worktree(projectId, worktreeId)
    const root = await realpath(wt.path)
    let real: string
    try {
      real = await realpath(isAbsolute(path) ? path : resolve(wt.path, path))
    } catch {
      throw pluginError('BAD_REQUEST', `${path} doesn't exist`)
    }
    if (!isInside(root, real, process.platform, true)) throw pluginError('PATH_DENIED', `The app must be inside this worktree (${wt.path}); ${path} is not`)
    if (!real.endsWith('.app') || !(await stat(real)).isDirectory()) throw pluginError('PATH_DENIED', `${path} is not a .app directory`)
    return real
  }
}
