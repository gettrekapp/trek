// A Workflows page field saved as it is edited (Settings tab). The rules:
// - The edit shows at once; it is saved 800 ms after the last change, on `commit` (blur, or a
//   select or checkbox right after its change) and when the editor goes away with it unsaved.
// - A value `same` as the stored one is not sent. A pause keeps such an edit (a trailing space
//   being typed); a commit drops it.
// - A value not `ready` (an input row the server would refuse) waits, unsent, until it is.
// - After a commit's save the field follows the stored value again; after a pause's save the edit
//   stays until the next commit, so the text under the cursor never changes while typing.
// - Saves are versioned: `save(value, expectedVersion)` sends the workflow against that version and
//   resolves with the stored one. One save at a time: a save asked for while one is on the wire
//   waits for it, then goes against the version that save returned. Until the window's mirror has
//   our own save (the stored `version` is below it), our value and version stand in for the stored
//   ones. So two quick saves of one field never send a stale version; another window's (or another
//   field's) save in between is a CONFLICT, shown inline (saveErrorText).
// - `save` should build its draft from the latest stored workflow (the store at call time, not a
//   render's): only this field is replaced.
// - A failure keeps the edit, with its error.
import { useEffect, useRef, useState } from 'react'
import { getBackend } from '../backend'
import { saveErrorText } from '../workflows'

export const SAVE_DELAY_MS = 800

export interface DraftValue<T> {
  /** What the field shows */
  value: T
  saving: boolean
  error: string | null
  change(next: T): void
  /** Save now (blur, a select's or checkbox's change) */
  commit(): void
}

interface Options<T> {
  /** The edit says nothing new over the stored value */
  same(edit: T, stored: T): boolean
  /** The edit may be sent; absent: always */
  ready?(edit: T): boolean
}

type Mode = 'auto' | 'commit'

interface Stored<T> {
  value: T
  version: number
}

/**
 * `stored` and `version`: the field's stored value and its workflow's version, as the window has
 * them. `save` sends `value` against `expectedVersion` and resolves with the version stored.
 */
export function useDraftValue<T>(
  stored: T,
  version: number,
  save: (value: T, expectedVersion: number) => Promise<{ version: number }>,
  { same, ready }: Options<T>
): DraftValue<T> {
  const [draft, setDraft] = useState<{ value: T } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const latest = useRef<Stored<T>>({ value: stored, version })
  latest.current = { value: stored, version }
  /** Our last save, while the mirror has not caught up with it */
  const known = useRef<Stored<T> | null>(null)
  const storedNow = (): Stored<T> => {
    const k = known.current
    return k && latest.current.version < k.version ? k : latest.current
  }
  const saveRef = useRef(save)
  saveRef.current = save
  const sameRef = useRef(same)
  sameRef.current = same
  const readyRef = useRef(ready)
  readyRef.current = ready
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** A save is on the wire; `again` is the send asked for meanwhile, made after it */
  const busy = useRef(false)
  const again = useRef<Mode | null>(null)

  const clearTimer = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }

  const send = async (mode: Mode): Promise<void> => {
    clearTimer()
    if (busy.current) {
      again.current = again.current === 'commit' ? 'commit' : mode
      return
    }
    const d = draftRef.current
    if (!d) return
    const settle = (): void => {
      if (mode === 'commit' && draftRef.current === d) {
        draftRef.current = null
        setDraft(null)
      }
    }
    const base = storedNow()
    if (sameRef.current(d.value, base.value)) {
      settle()
      return
    }
    const isReady = readyRef.current
    if (isReady && !isReady(d.value)) return
    busy.current = true
    setSaving(true)
    setError(null)
    const backend = getBackend()
    try {
      const result = await saveRef.current(d.value, base.version)
      known.current = { value: d.value, version: result.version }
      settle()
    } catch (err) {
      setError(saveErrorText(err) ?? backend.errors.inline(err) ?? 'Not saved: the connection dropped')
    } finally {
      busy.current = false
      setSaving(false)
    }
    const next = again.current
    again.current = null
    if (next) void send(next)
  }

  // Going away (another workflow selected, the page closed) with an edit unsaved: send it now.
  const sendRef = useRef(send)
  sendRef.current = send
  useEffect(
    () => () => {
      clearTimer()
      void sendRef.current('commit')
    },
    []
  )

  return {
    value: draft ? draft.value : storedNow().value,
    saving,
    error,
    change: (next) => {
      const d = { value: next }
      draftRef.current = d
      setDraft(d)
      setError(null)
      clearTimer()
      timer.current = setTimeout(() => void sendRef.current('auto'), SAVE_DELAY_MS)
    },
    commit: () => void sendRef.current('commit')
  }
}
