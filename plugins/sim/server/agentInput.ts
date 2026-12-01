// An agent's input to a simulator (iOS Simulator S4): taps and swipes in device points (the accessibility frames'
// space), turned into the input queue's 0–1 fractions with trek-sim's rotation-aware `screenInfo`, and text and
// buttons. They go through the person's queue as the agent viewer: one finger per device, first come, so while the
// person holds it (or another agent session is mid-gesture: they all share the agent viewer) a tap or swipe is refused
// CONFLICT. Text and buttons never conflict over the finger, but like any input they can be refused CONFLICT when the
// device's input is backed up. Once a touch has gone down its up is always sent. Each tap or swipe tells the project's windows where it touched (`sim.agentTouch`, fractions)
// so the column can draw it.
import { pluginError } from '../../../src/shared/plugins/server.ts'
import { BUTTONS, MAX_TEXT, type SimButton, type SimInput } from '../shared/input.ts'
import { AGENT_VIEWER, type InputQueue } from './inputQueue.ts'

/** How often a swipe moves the finger */
export const SWIPE_STEP_MS = 16
export const MAX_SWIPE_MS = 3_000
export const ANOTHER_AGENT = 'Another agent is touching the simulator; try again in a moment'

export interface Point { x: number; y: number }

export interface AgentTouch { udid: string; x: number; y: number; kind: 'tap' | 'swipe'; toX?: number; toY?: number }

export interface AgentInputOptions {
  queue: Pick<InputQueue, 'push' | 'fingerHeldBy'>
  helper: { request(op: string, params: Record<string, unknown>): Promise<unknown> }
  /** host.emit: `agentTouch` goes out as `sim.agentTouch` */
  emit(projectId: string, event: 'agentTouch', payload: AgentTouch): void
  /** For tests */
  wait?: (ms: number) => Promise<void>
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const clamp = (v: number): number => Math.min(1, Math.max(0, v))

export function createAgentInput(options: AgentInputOptions) {
  const { queue, helper } = options
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  /** The screen's size in points, now (it follows rotation) */
  const screen = async (udid: string): Promise<{ width: number; height: number }> => {
    const info = (await helper.request('screenInfo', { udid })) as { width?: unknown; height?: unknown } | null
    if (!info || !isNumber(info.width) || !isNumber(info.height) || info.width <= 0 || info.height <= 0) {
      throw pluginError('TOOL_ERROR', 'trek-sim sent a bad screen size')
    }
    return { width: info.width, height: info.height }
  }

  /** `point` (points) as fractions of `size`; BAD_REQUEST off the screen */
  const fractionOf = (point: unknown, size: { width: number; height: number }, what = 'the point'): Point => {
    const p = point as Partial<Point> | null
    if (!p || typeof p !== 'object' || !isNumber(p.x) || !isNumber(p.y)) throw pluginError('BAD_REQUEST', `${what} needs numeric x and y (points)`)
    if (p.x < 0 || p.y < 0 || p.x > size.width || p.y > size.height) {
      throw pluginError('BAD_REQUEST', `(${p.x}, ${p.y}) is outside the screen (${size.width}×${size.height} points)`)
    }
    return { x: clamp(p.x / size.width), y: clamp(p.y / size.height) }
  }

  const touch = (udid: string, phase: 'down' | 'move' | 'up', at: Point): Promise<unknown> =>
    queue.push(udid, AGENT_VIEWER, { t: 'touch', phase, x: at.x, y: at.y })

  /** One agent gesture at a time per device: every agent session shares the agent viewer */
  const notMidGesture = (udid: string): void => {
    if (queue.fingerHeldBy(udid) === AGENT_VIEWER) throw pluginError('CONFLICT', ANOTHER_AGENT)
  }

  /** A marker is only a picture: a throwing emit never fails the touch */
  const mark = (projectId: string, touch: AgentTouch): void => {
    try {
      options.emit(projectId, 'agentTouch', touch)
    } catch {
      // nothing to undo
    }
  }

  /** Lifts the agent's finger at `at` if it still holds it (after a failure) */
  const lift = async (udid: string, at: Point): Promise<void> => {
    if (queue.fingerHeldBy(udid) === AGENT_VIEWER) await touch(udid, 'up', at).catch(() => {})
  }

  return {
    /** Taps (`x`, `y`) in points */
    async tap(projectId: string, udid: string, x: unknown, y: unknown): Promise<void> {
      const at = fractionOf({ x, y }, await screen(udid))
      notMidGesture(udid)
      // Both go in at once: the up follows the down whatever trek-sim answers it.
      const [down, up] = await Promise.allSettled([touch(udid, 'down', at), touch(udid, 'up', at)])
      if (down.status === 'rejected') {
        await lift(udid, at)
        throw down.reason
      }
      if (up.status === 'rejected') throw up.reason
      mark(projectId, { udid, x: at.x, y: at.y, kind: 'tap' })
    },

    /** Swipes from `from` to `to` (points) over `durationMs`: down, a move every ~16 ms along the line, up */
    async swipe(projectId: string, udid: string, from: unknown, to: unknown, durationMs: unknown): Promise<void> {
      if (!isNumber(durationMs) || durationMs < 0 || durationMs > MAX_SWIPE_MS) {
        throw pluginError('BAD_REQUEST', `durationMs must be 0 to ${MAX_SWIPE_MS}`)
      }
      const size = await screen(udid)
      const start = fractionOf(from, size, 'from')
      const end = fractionOf(to, size, 'to')
      let last = start
      notMidGesture(udid)
      try {
        await touch(udid, 'down', start)
      } catch (err) {
        await lift(udid, start)
        throw err
      }
      const steps = Math.max(1, Math.round(durationMs / SWIPE_STEP_MS))
      const interval = durationMs / steps
      let failure: { err: unknown } | undefined
      const moves: Promise<unknown>[] = []
      try {
        mark(projectId, { udid, x: start.x, y: start.y, toX: end.x, toY: end.y, kind: 'swipe' })
        for (let i = 1; i <= steps && !failure; i++) {
          await wait(interval)
          if (failure) break
          const t = i / steps
          last = { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t }
          moves.push(touch(udid, 'move', last).catch((err) => { failure ??= { err } }))
        }
        await Promise.all(moves)
      } finally {
        if (queue.fingerHeldBy(udid) === AGENT_VIEWER) {
          const up = touch(udid, 'up', failure ? last : end)
          if (!failure) await up
          else await up.catch(() => {})
        }
      }
      if (failure) throw failure.err
    },

    /** Types `text` (the queue's `text` event); trek-sim's reply (`skipped` characters it couldn't type). Never conflicts over the finger; CONFLICT when input is backed up */
    async type(udid: string, text: unknown): Promise<unknown> {
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) {
        throw pluginError('BAD_REQUEST', `text must be 1 to ${MAX_TEXT} characters`)
      }
      return queue.push(udid, AGENT_VIEWER, { t: 'text', text })
    },

    /** Presses a hardware button. Never conflicts over the finger; CONFLICT when input is backed up */
    async press(udid: string, button: unknown): Promise<void> {
      if (typeof button !== 'string' || !(BUTTONS as readonly string[]).includes(button)) {
        throw pluginError('BAD_REQUEST', `button must be one of ${BUTTONS.join(', ')}`)
      }
      const event: SimInput = { t: 'button', name: button as SimButton }
      await queue.push(udid, AGENT_VIEWER, event)
    }
  }
}

export type AgentInput = ReturnType<typeof createAgentInput>
