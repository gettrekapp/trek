// The saved order's one-time write-back in the id form (applyProjection.ts offers it on every projection): one write
// per project per window. A failed write is tried again on a later projection only when the failure may pass (the
// link was down, or the server didn't answer in time), and only a few times: a refused or always-failing write is
// not resent on every patch. Pure: the write is the caller's.
import { errorCode } from './errors.ts'

/** The most times a window sends one project's write-back */
export const ORDER_WRITE_TRIES = 3

const TRANSIENT = new Set(['NOT_CONNECTED', 'TIMEOUT'])

export interface OrderWriteBack {
  /** The projection has an order to write back: sends it unless this project's is written, in flight, or given up on */
  offer(projectId: string, order: string[], write: (order: string[]) => Promise<void>): void
  /**
   * The link came up again: a write that ran out of tries on a down link gets a few more. One that went through, is in
   * flight, or was refused stays as it is.
   */
  connected(): void
  /** The window left the server: forget everything */
  reset(): void
}

export function createOrderWriteBack(): OrderWriteBack {
  /** The project the count is for */
  let project: string | null = null
  /** Its write is done, in flight or given up on */
  let settled = false
  let tries = 0
  return {
    offer(projectId, order, write) {
      if (projectId !== project) {
        project = projectId
        settled = false
        tries = 0
      }
      if (settled || tries >= ORDER_WRITE_TRIES) return
      tries++
      settled = true
      write(order).catch((err: unknown) => {
        // Tried again on a later projection only when the failure may pass, and while the window is still on that project.
        if (project === projectId && TRANSIENT.has(errorCode(err) ?? '')) settled = false
      })
    },
    connected() {
      tries = 0
    },
    reset() {
      project = null
      settled = false
      tries = 0
    }
  }
}
