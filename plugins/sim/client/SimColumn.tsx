// The Simulator column beside a worktree's terminal (iOS Simulator S1b-1): one controller per mounted worktree,
// its state as a header and a body (the live canvas, or a message). The logic is controller.ts's and view.ts's.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { usePluginHost, type WorktreeSlotProps } from '../../../src/shared/plugins/client.ts'
import { createSimApi, openSimStream } from './api.ts'
import { createSimController, type SimController, type SimViewState } from './controller.ts'
import { keepsLastFrame, simColumnView, UNMAPPED_TEXT } from './view.ts'

const INITIAL: SimViewState = { kind: 'connecting', device: null, busy: null }
const noSubscribe = (): (() => void) => () => {}
const initialState = (): SimViewState => INITIAL

/** The parts of a WebCodecs VideoFrame drawn here */
interface Frame { close(): void }

/** Keyed by worktree, so nothing (controller, last frame, size) carries over from the previous one */
export function SimColumn(props: WorktreeSlotProps): React.JSX.Element {
  return <SimColumnBody key={props.worktree.id} {...props} />
}

function SimColumnBody({ worktree }: WorktreeSlotProps): React.JSX.Element {
  const host = usePluginHost()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [controller, setController] = useState<SimController | null>(null)

  useEffect(() => {
    if (!worktree.id) return
    const c = createSimController({
      worktreeId: worktree.id,
      api: createSimApi(host),
      openStream: (id) => openSimStream(host, id),
      onDeviceEvent: (listener) => host.onEvent('device', listener),
      onFrame: (frame) => {
        // A frame holds decoder memory: always closed, drawn or not
        try {
          const canvas = canvasRef.current
          const ctx = canvas?.getContext('2d')
          if (canvas && ctx) ctx.drawImage(frame as CanvasImageSource, 0, 0, canvas.width, canvas.height)
        } finally {
          ;(frame as Frame).close()
        }
      },
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (id) => window.clearTimeout(id as number)
    })
    setController(c)
    void c.start()
    const offChanged = host.onChanged(() => void c.refresh())
    return () => {
      offChanged()
      c.stop()
      setController(null)
    }
  }, [host, worktree.id])

  const state = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getState ?? initialState)
  const [hadFrames, setHadFrames] = useState(false)
  const keep = keepsLastFrame(hadFrames, state)
  if (keep !== hadFrames) setHadFrames(keep)
  // A stream that ended for good leaves no stale picture for the next one to flash
  useEffect(() => {
    const canvas = canvasRef.current
    if (!keep && canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
  }, [keep])
  // The canvas keeps the last stream's size while it reconnects
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  if (state.kind === 'streaming' && (size?.width !== state.format.width || size?.height !== state.format.height)) {
    setSize({ width: state.format.width, height: state.format.height })
  }
  const view = worktree.id
    ? simColumnView(state, keep)
    : { ...simColumnView(state, false), status: '', message: UNMAPPED_TEXT, spinner: false, headerAction: null }

  return (
    <div className="sim-column">
      <div className="sim-header">
        <span className="sim-device" title={state.device?.udid}>{state.device?.name ?? 'Simulator'}</span>
        <span className="sim-status" role="status">{view.status}</span>
        {view.headerAction === 'boot' && (
          <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.boot()}>
            Boot
          </button>
        )}
        {view.headerAction === 'shutdown' && (
          <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.shutdown()}>
            Shut down
          </button>
        )}
      </div>
      <div className="sim-body">
        {/* Mounted while a stream has a size, so the last frame stays (grayed) while it reconnects */}
        {size && (
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={state.device ? `${state.device.name} screen` : 'Simulator screen'}
            className={`sim-canvas${view.canvas === 'dim' ? ' dim' : ''}`}
            hidden={view.canvas === 'hidden'}
            width={size.width}
            height={size.height}
          />
        )}
        {(view.message || view.spinner) && (
          <div className={`sim-message${view.canvas !== 'hidden' ? ' over' : ''}`}>
            {view.spinner && <span className="sim-spinner" aria-hidden="true" />}
            {view.message && <span>{view.message}</span>}
            {view.bootButton && (
              <button type="button" className="sim-button" disabled={view.busy} onClick={() => void controller?.boot()}>
                Boot
              </button>
            )}
            {view.retry && (
              <button type="button" className="sim-button" onClick={() => void controller?.retry()}>
                Retry
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
