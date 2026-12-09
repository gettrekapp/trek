// server/src/serverLabels/service.ts — this server's labels (L): detected ones in memory (a pass at
// start and on server.detectLabels), custom tags in the config (server.setTags, or the file edited).
import { EventEmitter } from 'node:events'
import type { ConfigStore } from '../configStore.ts'
import { codedError } from '../errors.ts'
import { isLabel, normalizeTags, type ServerLabels } from '../../../src/shared/serverLabels.ts'

export interface LabelsServiceDeps {
  /** One detection pass: the labels found (never throws; detect.ts's detectLabels) */
  detect: () => Promise<string[]>
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

export class ServerLabelsService {
  private detected: string[] = []
  private custom: string[]
  private pass: Promise<ServerLabels> | null = null
  private readonly events = new EventEmitter<{ change: [ServerLabels] }>()
  /** The first detection pass has ended */
  ready = false

  private readonly store: ConfigStore
  private readonly deps: LabelsServiceDeps

  constructor(store: ConfigStore, deps: LabelsServiceDeps) {
    this.store = store
    this.deps = deps
    this.custom = this.fromConfig()
    store.on('change', () => {
      const next = this.fromConfig()
      if (same(next, this.custom)) return
      this.custom = next
      this.emit()
    })
  }

  current(): ServerLabels {
    return { detected: [...this.detected], custom: [...this.custom] }
  }

  onChange(listener: (labels: ServerLabels) => void): () => void {
    this.events.on('change', listener)
    return () => this.events.off('change', listener)
  }

  /** Runs a pass (one shared while in flight); notifies only when the detected list changed. */
  detect(): Promise<ServerLabels> {
    this.pass ??= this.deps.detect().then(
      (found) => {
        this.pass = null
        const changed = !same(found, this.detected)
        this.detected = found
        this.ready = true
        if (changed) this.emit()
        return this.current()
      },
      (err) => {
        this.pass = null
        // The pass ended: keep the old detected labels, but don't leave home out as "still detecting labels" forever.
        this.ready = true
        console.warn(`[labels] detection failed: ${err instanceof Error ? err.message : String(err)}`)
        return this.current()
      }
    )
    return this.pass
  }

  /** Replaces the custom tags (saved in the config). BAD_REQUEST naming a bad tag; nothing saved then. */
  setTags(raw: unknown): ServerLabels {
    let tags: string[]
    try {
      tags = normalizeTags(raw)
    } catch (err) {
      throw codedError('BAD_REQUEST', (err as Error).message)
    }
    this.store.update((c) => {
      if (tags.length > 0) c.tags = tags
      else delete c.tags
    })
    // The store's change event already updated `custom` (update emits synchronously); set it anyway for a store that doesn't.
    if (!same(tags, this.custom)) {
      this.custom = tags
      this.emit()
    }
    return this.current()
  }

  private fromConfig(): string[] {
    return (this.store.config.tags ?? []).filter((t) => typeof t === 'string' && isLabel(t))
  }

  private emit(): void {
    this.events.emit('change', this.current())
  }
}
