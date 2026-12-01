// What the page tells the app to show in the Simulator screen's header (iOS Simulator S5): the desktop column's
// header (plugins/sim/client/view.ts) plus the device's name, whether it is the worktree's own, and whether an agent
// touched it in the last AGENT_BADGE_MS. Pure.
import type { SimViewState } from '../../../../plugins/sim/client/controller.ts'
import { simColumnView } from '../../../../plugins/sim/client/view.ts'
import type { PageView } from './bridge.ts'

export function pageView(state: SimViewState, hadFrames: boolean, agent = false): PageView {
  const v = simColumnView(state, hadFrames)
  return { kind: state.kind, status: v.status, headerAction: v.headerAction, busy: v.busy, deviceName: state.device?.name ?? null, own: state.own, agent }
}
