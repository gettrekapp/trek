// The sim plugin's input queue (iOS Simulator S2): viewer input on its way to trek-sim's `input` op, one queue per
// device. One request is in flight per device and the rest wait in order. A pointer move replaces a move the same
// viewer has queued behind it (only the newest position matters); downs, ups, keys, text, buttons and rotations are
// never coalesced. A device has one finger: the first viewer to press holds it until it lifts (or leaves), and the
// other viewers' touches are ignored meanwhile. An `up` (touch or key) is never refused, even past the cap: a refused
// one would leave the finger or the key down. Keys are tracked per viewer, so a viewer that leaves (or a stream that
// ends) has its keys released like its finger.
//
// A `tap` (down, hold and up in one trek-sim send, S4) is refused while anyone's finger is down and never holds it.
//
// A push settles with trek-sim's reply (S4: an agent waits for its input) or rejects with its error; a touch refused
// because another viewer holds the finger, or input refused at the cap, rejects CONFLICT (a move or up when nobody
// holds the finger rejects CONFLICT too, saying the touch ended). A move coalesced away settles
// with the move that replaced it; one dropped (its viewer left, or at the cap) settles with nothing; input dropped by
// `clear` rejects. Every promise has a handler attached already, so a caller may ignore it (the stream does).
import { pluginError } from '../../../src/shared/plugins/server.ts'
import type { SimInput } from '../shared/input.ts'

/** Items waiting per device, not counting the one in flight */
export const MAX_QUEUED = 256
/** The agents' viewer id for text and buttons (S4); each agent gesture takes its own negative id. Stream viewers count from 1 */
export const AGENT_VIEWER = 0
/** An agent's viewer id (0 or below), not a stream viewer's */
export const isAgentViewer = (viewerId: number): boolean => viewerId < 1
export const TOUCHING = 'The person is touching the simulator; try again in a moment'
export const ANOTHER_AGENT = 'Another agent is touching the simulator; try again in a moment'
const TOUCH_ENDED = 'The touch ended (the stream stopped?)'
const BACKED_UP = "The simulator's input is backed up; try again in a moment"
const STOPPED = 'The simulator stopped taking input (did it shut down?)'
const FAILURE_LOG_MS = 60_000

interface Waiter { resolve(reply: unknown): void; reject(err: unknown): void }
interface Item { viewerId: number; event: SimInput; waiters: Waiter[] }
interface DeviceQueue {
  items: Item[]
  busy: boolean
  /** Who holds the device's finger, and where it was last put */
  finger?: { viewerId: number; x: number; y: number }
  /** Key usages each viewer holds down (as queued) */
  keys: Map<number, Set<number>>
  /** The queue overflowed and said so (again only once it has drained below half, or was cleared) */
  warnedFull: boolean
  /** When a failed send was last logged */
  failureLoggedAt?: number
  /** When characters trek-sim couldn't type were last logged */
  skipLoggedAt?: number
}

export interface InputQueueOptions {
  /** trek-sim's reply; `{skipped: n}` for a `text` with characters the layout can't type (they were left out) */
  send(udid: string, event: SimInput): Promise<unknown>
  log: { warn(message: string): void }
  now?: () => number
}

const isMove = (item: Item | undefined): boolean => item?.event.t === 'touch' && item.event.phase === 'move'
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const settle = (item: Item, reply?: unknown): void => { for (const w of item.waiters) w.resolve(reply) }
const fail = (item: Item, err: unknown): void => { for (const w of item.waiters) w.reject(err) }

/** A promise for `item`'s outcome, with a handler attached so ignoring it is safe */
function outcome(item: Item): Promise<unknown> {
  const promise = new Promise<unknown>((resolve, reject) => item.waiters.push({ resolve, reject }))
  promise.catch(() => {})
  return promise
}
const refused = (message: string): Promise<unknown> => {
  const promise = Promise.reject(pluginError('CONFLICT', message))
  promise.catch(() => {})
  return promise
}

export function createInputQueue(options: InputQueueOptions) {
  const now = options.now ?? Date.now
  const queues = new Map<string, DeviceQueue>()

  const queueFor = (udid: string): DeviceQueue => {
    let q = queues.get(udid)
    if (!q) {
      q = { items: [], busy: false, warnedFull: false, keys: new Map() }
      queues.set(udid, q)
    }
    return q
  }

  const pump = async (udid: string, q: DeviceQueue): Promise<void> => {
    if (q.busy) return
    q.busy = true
    try {
      for (let item = q.items.shift(); item; item = q.items.shift()) {
        if (q.items.length < MAX_QUEUED / 2) q.warnedFull = false
        try {
          const reply = await options.send(udid, item.event)
          settle(item, reply)
          const skipped = (reply as { skipped?: unknown } | null | undefined)?.skipped
          if (typeof skipped === 'number' && skipped > 0) {
            const at = now()
            if (q.skipLoggedAt === undefined || at - q.skipLoggedAt >= FAILURE_LOG_MS) {
              q.skipLoggedAt = at
              options.log.warn(`sim: ${udid} couldn't type ${skipped} character${skipped === 1 ? '' : 's'} on its keyboard layout (left out)`)
            }
          }
        } catch (err) {
          fail(item, err)
          const at = now()
          if (q.failureLoggedAt === undefined || at - q.failureLoggedAt >= FAILURE_LOG_MS) {
            q.failureLoggedAt = at
            options.log.warn(`sim: input to ${udid} failed: ${messageOf(err)}`)
          }
        }
      }
    } finally {
      q.busy = false
    }
  }

  /** Adds `item` within the cap (`force`: past it too); false if it was refused */
  const enqueue = (udid: string, q: DeviceQueue, item: Item, force = false): boolean => {
    const last = q.items.at(-1)
    if (isMove(item) && isMove(last) && last!.viewerId === item.viewerId) {
      item.waiters.unshift(...last!.waiters)
      q.items[q.items.length - 1] = item
      return true
    }
    if (q.items.length >= MAX_QUEUED && !force) {
      if (!q.warnedFull) {
        q.warnedFull = true
        options.log.warn(`sim: input to ${udid} is backed up (${MAX_QUEUED} waiting); dropping input`)
      }
      // A new move is dropped; anything else takes a queued move's place, or is refused when there is none.
      if (isMove(item)) return false
      const at = q.items.findIndex(isMove)
      if (at < 0) return false
      for (const dropped of q.items.splice(at, 1)) settle(dropped)
    }
    q.items.push(item)
    void pump(udid, q)
    return true
  }

  /** Key ups for the keys `viewerId` holds down */
  const releaseKeys = (udid: string, q: DeviceQueue, viewerId: number): void => {
    const down = q.keys.get(viewerId)
    q.keys.delete(viewerId)
    for (const usage of down ?? []) enqueue(udid, q, { viewerId, event: { t: 'key', dir: 'up', usage }, waiters: [] }, true)
  }

  return {
    push(udid: string, viewerId: number, event: SimInput): Promise<unknown> {
      const q = queueFor(udid)
      const item: Item = { viewerId, event, waiters: [] }
      const result = outcome(item)
      if (event.t === 'touch') {
        const held = q.finger
        if (event.phase !== 'down' && !held) return refused(TOUCH_ENDED)
        if (held && held.viewerId !== viewerId) return refused(isAgentViewer(held.viewerId) ? ANOTHER_AGENT : TOUCHING)
        if (!enqueue(udid, q, item, event.phase === 'up')) return refused(BACKED_UP)
        q.finger = event.phase === 'up' ? undefined : { viewerId, x: event.x, y: event.y }
        return result
      }
      if (event.t === 'tap') {
        // A whole tap (S4): only while nobody's finger is down (trek-sim refuses one then); it never holds the finger
        const held = q.finger
        if (held) return refused(isAgentViewer(held.viewerId) ? ANOTHER_AGENT : TOUCHING)
        return enqueue(udid, q, item) ? result : refused(BACKED_UP)
      }
      if (event.t === 'key') {
        const down = q.keys.get(viewerId)
        if (event.dir === 'up') {
          // Only an up for a key this viewer holds is forced past the cap; one it never pressed is dropped
          if (!down?.has(event.usage)) return Promise.resolve(undefined)
          if (!enqueue(udid, q, item, true)) return refused(BACKED_UP)
          down.delete(event.usage)
          if (down.size === 0) q.keys.delete(viewerId)
          return result
        }
        if (!enqueue(udid, q, item)) return refused(BACKED_UP)
        if (down) down.add(event.usage)
        else q.keys.set(viewerId, new Set([event.usage]))
        return result
      }
      return enqueue(udid, q, item) ? result : refused(BACKED_UP)
    },
    /** Who holds the device's finger now (as queued), if anyone */
    fingerHeldBy(udid: string): number | undefined {
      return queues.get(udid)?.finger?.viewerId
    },
    /** `viewerId` left: its queued moves go, a finger it held is lifted where it was, and its keys down are released */
    viewerGone(udid: string, viewerId: number): void {
      const q = queues.get(udid)
      if (!q) return
      q.items = q.items.filter((item) => {
        const drop = item.viewerId === viewerId && isMove(item)
        if (drop) settle(item)
        return !drop
      })
      const finger = q.finger
      if (finger?.viewerId === viewerId) {
        q.finger = undefined
        enqueue(udid, q, { viewerId, event: { t: 'touch', phase: 'up', x: finger.x, y: finger.y }, waiters: [] }, true)
      }
      releaseKeys(udid, q, viewerId)
    },
    /**
     * The device's stream ended, or it isn't booted. Without `lift` (it left booted): queued input, the finger and the
     * keys down are dropped (what waited rejects). `lift` (the device is still booted; only the stream is gone): the
     * stream viewers' queued input goes, a finger one of them held is lifted where it was and their keys are released;
     * agents' input and an agent's finger are left alone (S4: an agent needs no stream).
     */
    clear(udid: string, opts: { lift?: boolean } = {}): void {
      const q = queues.get(udid)
      if (!q) return
      const finger = q.finger
      q.warnedFull = false
      if (!opts.lift) {
        for (const item of q.items) fail(item, pluginError('TOOL_ERROR', STOPPED))
        q.items = []
        q.finger = undefined
        q.keys.clear()
        return
      }
      q.items = q.items.filter((item) => {
        if (isAgentViewer(item.viewerId)) return true
        fail(item, pluginError('TOOL_ERROR', STOPPED))
        return false
      })
      if (finger && !isAgentViewer(finger.viewerId)) {
        q.finger = undefined
        enqueue(udid, q, { viewerId: finger.viewerId, event: { t: 'touch', phase: 'up', x: finger.x, y: finger.y }, waiters: [] }, true)
      }
      for (const viewerId of [...q.keys.keys()]) if (!isAgentViewer(viewerId)) releaseKeys(udid, q, viewerId)
    }
  }
}

export type InputQueue = ReturnType<typeof createInputQueue>
