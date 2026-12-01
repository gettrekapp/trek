// An agent's input to a simulator (iOS Simulator S4): taps and swipes in device points (the accessibility frames'
// space), turned into the input queue's 0–1 fractions with trek-sim's rotation-aware `screenInfo`, and text and
// buttons. They go through the person's queue, each gesture as a viewer of its own: one finger per device, first come,
// so while the person holds it (or another agent's gesture does: one agent gesture at a time per device) a tap or
// swipe is refused CONFLICT. A tap is one `tap` event (trek-sim sends down, a ~50 ms hold and up together); a swipe is
// down, moves and up, and once its down has gone in its up is always sent. Text and buttons never conflict over the
// finger, but like any input they can be refused CONFLICT when the device's input is backed up. Each tap or swipe tells
// the project's windows where it touched (`sim.agentTouch`, fractions) so the column can draw it.
import { pluginError } from '../../../src/shared/plugins/server.ts'
import { BUTTONS, MAX_TEXT, type SimButton, type SimInput } from '../shared/input.ts'
import { AGENT_VIEWER, ANOTHER_AGENT, isAgentViewer, type InputQueue } from './inputQueue.ts'

export { ANOTHER_AGENT }

/** How often a swipe moves the finger */
export const SWIPE_STEP_MS = 16
export const MAX_SWIPE_MS = 3_000
/**
 * After typed text is in (trek-sim drains it), how long to wait before replying: a field's first text can take
 * ~600 ms more to show, and an agent that looks right away and sees nothing types it again
 */
export const TYPE_SETTLE_MS = 700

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

  // Each gesture is its own viewer (-1, -2, …): a gesture lifts only its own finger
  let lastGesture = 0
  const gestureId = (): number => {
    lastGesture = lastGesture <= -1_000_000_000 ? -1 : lastGesture - 1
    return lastGesture
  }
  const touch = (udid: string, viewer: number, phase: 'down' | 'move' | 'up', at: Point): Promise<unknown> =>
    queue.push(udid, viewer, { t: 'touch', phase, x: at.x, y: at.y })
  const holds = (udid: string, viewer: number): boolean => queue.fingerHeldBy(udid) === viewer

  /** One agent gesture at a time per device */
  const notMidGesture = (udid: string): void => {
    const held = queue.fingerHeldBy(udid)
    if (held !== undefined && isAgentViewer(held)) throw pluginError('CONFLICT', ANOTHER_AGENT)
  }

  /** A marker is only a picture: a throwing emit never fails the touch */
  const mark = (projectId: string, touch: AgentTouch): void => {
    try {
      options.emit(projectId, 'agentTouch', touch)
    } catch {
      // nothing to undo
    }
  }

  /** Lifts the gesture's finger at `at` if it still holds it (after a failure) */
  const lift = async (udid: string, viewer: number, at: Point): Promise<void> => {
    if (holds(udid, viewer)) await touch(udid, viewer, 'up', at).catch(() => {})
  }

  return {
    /** Taps (`x`, `y`) in points */
    async tap(projectId: string, udid: string, x: unknown, y: unknown): Promise<void> {
      const at = fractionOf({ x, y }, await screen(udid))
      notMidGesture(udid)
      // One tap event: trek-sim sends down, a ~50 ms hold and up together, so it can't turn into a long press
      await queue.push(udid, gestureId(), { t: 'tap', x: at.x, y: at.y })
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
      const viewer = gestureId()
      try {
        await touch(udid, viewer, 'down', start)
      } catch (err) {
        await lift(udid, viewer, start)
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
          moves.push(touch(udid, viewer, 'move', last).catch((err) => { failure ??= { err } }))
        }
        await Promise.all(moves)
      } finally {
        if (holds(udid, viewer)) {
          const up = touch(udid, viewer, 'up', failure ? last : end)
          if (!failure) await up
          else await up.catch(() => {})
        }
      }
      if (failure) throw failure.err
    },

    /**
     * Types `text` (the queue's `text` event, settled) and waits TYPE_SETTLE_MS so it shows before the agent looks;
     * trek-sim's reply (`skipped` characters it couldn't type). Never conflicts over the finger; CONFLICT when input
     * is backed up
     */
    async type(udid: string, text: unknown): Promise<unknown> {
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT) {
        throw pluginError('BAD_REQUEST', `text must be 1 to ${MAX_TEXT} characters`)
      }
      const reply = await queue.push(udid, AGENT_VIEWER, { t: 'text', text, settle: true })
      await wait(TYPE_SETTLE_MS)
      return reply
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
