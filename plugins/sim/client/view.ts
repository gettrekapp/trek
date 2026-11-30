// What the Simulator column shows for a view state (iOS Simulator S1b-1): the header's status and button, the
// body's message, spinner and buttons, and whether the canvas shows. Pure; SimColumn.tsx renders it.
import type { SimViewState } from './controller.ts'
import { deviceStateLabel } from './devices.ts'

export const CHOOSE_DEVICE_TEXT = 'Choose a device in Settings → Simulator'
export const UNMAPPED_TEXT = "This worktree isn't known to the server yet"

export interface SimColumnView {
  /** The header's state text */
  status: string
  /** The header's button: Boot for a shut-down device, Shut down for a booted or booting one */
  headerAction: 'boot' | 'shutdown' | null
  /** The header's button is disabled: a Boot or Shut down is in flight */
  busy: boolean
  /** The body's centered message, or null */
  message: string | null
  spinner: boolean
  /** A Boot button under the message */
  bootButton: boolean
  /** A Retry button under the message */
  retry: boolean
  /** live: the stream draws; dim: the last frame, grayed, while reconnecting; hidden: no canvas */
  canvas: 'live' | 'dim' | 'hidden'
  /** The canvas and the Home, Rotate and ⋯ buttons drive the simulator: streaming with a frame */
  inputEnabled: boolean
}

/** Whether the column still has a frame worth showing: set by a decoded frame, kept while reconnecting, dropped otherwise. */
export function keepsLastFrame(hadFrames: boolean, state: SimViewState): boolean {
  if (state.kind === 'streaming') return state.hasFrame || hadFrames
  if (state.kind === 'connecting') return hadFrames
  return false
}

export function simColumnView(state: SimViewState, hadFrames: boolean): SimColumnView {
  const deviceState = state.device?.state
  const withDevice = state.kind !== 'unavailable' && state.kind !== 'off' && state.kind !== 'noDevice' && state.device !== null
  const headerAction: SimColumnView['headerAction'] =
    !withDevice || state.kind === 'shutdown'
      ? null
      : state.busy === 'boot' || state.kind === 'booting' || deviceState === 'booted' || deviceState === 'booting'
        ? 'shutdown'
        : deviceState === 'shutdown'
          ? 'boot'
          : null
  const base: SimColumnView = {
    status: deviceState ? deviceStateLabel(deviceState) : '',
    headerAction,
    busy: state.busy !== null,
    message: null,
    spinner: false,
    bootButton: false,
    retry: false,
    canvas: 'hidden',
    inputEnabled: false
  }
  switch (state.kind) {
    case 'unavailable':
      return { ...base, status: 'Unavailable', message: state.problem }
    case 'off':
      return { ...base, status: 'Off', message: 'The iOS Simulator plugin is off for this project' }
    case 'noDevice':
      return { ...base, status: 'No device', message: CHOOSE_DEVICE_TEXT }
    case 'shutdown':
      return state.busy === 'shutdown' || deviceState === 'shuttingDown'
        ? { ...base, status: 'Shutting down…', message: 'Shutting down…', spinner: true }
        : { ...base, status: 'Shut down', message: 'The simulator is shut down', bootButton: true }
    case 'booting':
      return { ...base, status: 'Booting…', message: 'Booting…', spinner: true }
    case 'connecting':
      return hadFrames
        ? { ...base, status: 'Reconnecting…', spinner: true, canvas: 'dim' }
        : { ...base, status: 'Connecting…', message: 'Connecting…', spinner: true }
    case 'streaming':
      // Until the first frame decodes, the spinner (over the last frame, if any)
      return !state.hasFrame
        ? { ...base, status: 'Connecting…', spinner: true, canvas: hadFrames ? 'dim' : 'live' }
        : { ...base, status: 'Live', canvas: 'live', inputEnabled: true }
    case 'noStream':
      return { ...base, message: "This server can't stream the simulator (update trek-server)" }
    case 'unsupported':
      return { ...base, message: "This browser can't play the simulator (WebCodecs/H.264)" }
    case 'error':
      return { ...base, status: 'Error', message: state.message, retry: true }
  }
}
