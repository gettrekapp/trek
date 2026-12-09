// The iOS Simulator plugin's server side (iOS Simulator S1a): trek-sim, the sim.* methods, /sim/stream; S4: the MCP
// tools agents drive the worktree's simulator with.
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { defineServerPlugin, type PluginInstance, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import { SIM_MANIFEST } from '../manifest.ts'
import { createAgentInput } from './agentInput.ts'
import { createDevices } from './devices.ts'
import { simHandlers } from './handlers.ts'
import { createHelper, unavailableHelper } from './helper.ts'
import { createOwned } from './owned.ts'
import { simLabels } from './labels.ts'
import { simLifecycle } from './lifecycle.ts'
import { sweepOrphans } from './sweep.ts'
import { createStreams } from './streams.ts'
import { resolveHelperCommand } from './helperPath.ts'
import { SIM_MCP_INSTRUCTIONS, simTools } from './tools.ts'

/**
 * Tests run the fake helper (`node fakeTrekSim.mjs`) and script it through `spawnEnv`; `machine` stands in for
 * process.platform and process.arch.
 */
export interface SimOptions {
  helperCommand?: string
  helperArgs?: string[]
  spawnEnv?: Record<string, string>
  machine?: { platform: string; arch: string }
  /** Stands in for /sim/stream's viewer count per device (the boot limit's "nobody is watching") */
  viewers?: (udid: string) => number
  /** How long after setup the orphan sweep runs (default SWEEP_DELAY_MS) */
  sweepDelayMs?: number
}

/**
 * The orphan sweep waits this long after setup. Projects (with their saved worktree rows) are loaded before plugins
 * are set up, but the rows are as last saved: the git poller's first pass (within a second or two of start) marks a
 * worktree removed outside Trek missing, and brings back one whose volume is mounted again. The sweep goes after it.
 */
export const SWEEP_DELAY_MS = 15_000

export const NEEDS_APPLE_SILICON = 'The iOS Simulator needs an Apple silicon Mac (Xcode 27 runs only on Apple silicon)'

/** Why trek-sim can't run on this machine before trying it: an Intel Mac (trek-sim ships arm64 only) */
export function machineProblem(machine: { platform: string; arch: string }): string | undefined {
  return machine.platform === 'darwin' && machine.arch !== 'arm64' ? NEEDS_APPLE_SILICON : undefined
}

export function setupSim(host: ServerPluginHost, options: SimOptions = {}): PluginInstance {
  const cwd = dirname(host.dataFile('devices.json'))
  const problem = machineProblem(options.machine ?? { platform: process.platform, arch: process.arch })
  const helperCommand = options.helperCommand ?? (problem ? '' : resolveHelperCommand(host))
  const helper = problem ? unavailableHelper(problem) : createHelper({
    command: helperCommand,
    ...(options.helperArgs ? { args: options.helperArgs } : {}),
    cwd,
    spawn: (command, args, spawnOptions) =>
      host.spawn(command, args, options.spawnEnv ? { ...spawnOptions, env: { ...spawnOptions.env, ...options.spawnEnv } } : spawnOptions),
    log: host.log
  })
  const owned = createOwned({ file: host.dataFile('devices.json'), log: (m) => host.log.warn(m) })
  const devices = createDevices(host, helper, owned)
  const streams = createStreams(host, helper, devices)
  devices.setViewers(options.viewers ?? streams.viewers)
  // An agent's taps and swipes go through the viewers' queue: one finger per device
  const agent = createAgentInput({ queue: streams.input, helper, emit: (projectId, event, payload) => void host.emit(projectId, event, payload) })
  const log = (m: string): void => host.log.warn(m)
  const emitOwned = (projectId: string, worktreeId: string): void => void host.emit(projectId, 'owned', { projectId, worktreeId })
  const lifecycle = simLifecycle({ host, owned, devices, log, emit: emitOwned })
  // A remove with sim:destroy unticked runs no teardown: the removal itself says to forget the device.
  host.onActivity((event) => {
    if (event.kind === 'worktree.removed') void lifecycle.removed(event).catch((err) => log(`[sim] after a remove: ${err instanceof Error ? err.message : String(err)}`))
  })
  // Not on a machine where trek-sim can't run (nothing to list or delete with); only when there is something to sweep.
  const sweepTimer = !problem && owned.all().length > 0
    ? setTimeout(() => void sweepOrphans({ host, owned, devices, listed: () => devices.list(), log }), options.sweepDelayMs ?? SWEEP_DELAY_MS)
    : undefined
  sweepTimer?.unref?.()
  return {
    handlers: simHandlers(helper, devices),
    streams: { stream: streams.accept },
    // Not on a machine where trek-sim can't run: tools that could only fail aren't offered
    ...(problem ? {} : { mcpTools: simTools({ host, helper, devices, agent }), mcpInstructions: SIM_MCP_INSTRUCTIONS }),
    worktreeLifecycle: lifecycle,
    labels: () =>
      simLabels({
        problem: problem ?? (process.platform === 'darwin' ? undefined : 'not macOS'),
        // 'trek-sim' (no path) is the PATH fallback: count it only if the login shell finds it, which run() below would show anyway
        helperExists: () => helperCommand !== '' && (helperCommand === 'trek-sim' || existsSync(helperCommand)),
        run: () => host.run('xcrun', ['simctl', 'list', 'runtimes', '--json'], { timeoutMs: 10_000 })
      }),
    // TREK_SIM_UDID (S3): the worktree's device at session start, from the registry and settings only (no helper
    // call, no check that it still exists; sim_device in S4 is the live answer).
    sessionEnv: (projectId, wt) => {
      if (problem) return undefined
      const own = wt.branch ? owned.find(projectId, wt.repoId, wt.branch) : undefined
      const udid = own?.udid ?? host.repoSettings(projectId, wt.repoId).projectDevice
      return typeof udid === 'string' && udid !== '' ? { TREK_SIM_UDID: udid } : undefined
    },
    dispose: () => {
      clearTimeout(sweepTimer)
      streams.closeAll()
      helper.stop()
    }
  }
}

export const simServerPlugin = defineServerPlugin({ manifest: SIM_MANIFEST, setup: (host) => setupSim(host) })
