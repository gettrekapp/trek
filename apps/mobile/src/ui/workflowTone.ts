// A workflow run's or step's mark colour (W4b): green done, red failed, amber going, grey the rest.
import type { Tone } from '../logic/workflows.ts'
import { colors } from './theme.ts'

export const TONE_COLOR: Record<Tone, string> = { ok: colors.ok, bad: colors.danger, active: colors.attention, muted: colors.muted }
