// The sim plugin's server label (server labels L): `ios-simulator` when trek-sim can run here and
// Xcode has an available iOS simulator runtime.
export interface SimLabelDeps {
  /** machineProblem's answer: set on a machine where trek-sim can't run */
  problem: string | undefined
  helperExists: () => boolean
  /** `xcrun simctl list runtimes --json`'s stdout */
  run: () => Promise<string>
}

export async function simLabels(d: SimLabelDeps): Promise<string[]> {
  if (d.problem || !d.helperExists()) return []
  try {
    const parsed = JSON.parse(await d.run()) as { runtimes?: { platform?: string; isAvailable?: boolean }[] }
    return (parsed.runtimes ?? []).some((r) => r.platform === 'iOS' && r.isAvailable === true) ? ['ios-simulator'] : []
  } catch {
    return []
  }
}
