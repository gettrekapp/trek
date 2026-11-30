// The iOS Simulator plugin's client half (S1b-1): the Simulator column beside a worktree's terminal, its header
// toggle, and Settings → Simulator (the repository's device).
import { defineClientPlugin } from '../../../src/shared/plugins/client.ts'
import { SIM_MANIFEST } from '../manifest.ts'
import './sim.css'
import { DeviceSettings } from './DeviceSettings.tsx'
import { SimChip } from './SimChip.tsx'
import { SimColumn } from './SimColumn.tsx'

export const simClientPlugin = defineClientPlugin({
  manifest: SIM_MANIFEST,
  slots: {
    worktreeSide: { title: 'Simulator', defaultWidth: 380, minWidth: 260, maxWidth: 720, Component: SimColumn },
    worktreeChip: SimChip,
    repoSettings: { title: 'Simulator', Component: DeviceSettings }
  }
})
