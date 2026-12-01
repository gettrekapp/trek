// The simulators the helper knows (iOS Simulator S1a): the list, the last state of each, and which one a worktree uses.
// S3: a worktree's own simulator, ahead of its repository's project device.
import { basename } from 'node:path'
import { pluginError, type PluginWorktree, type ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Helper } from './helper.ts'
import { ownName, type Owned, type OwnRecord } from './owned.ts'

export interface SimDevice { udid: string; name: string; state: string; runtime: string; deviceType: string; owned?: boolean }

export const NEEDS_BRANCH = 'Own simulators need a branch'
export const CHOOSE_FIRST = "Choose the repository's simulator first"
/** How long after an agent's input the boot limit treats the device as watched (S4) */
export const AGENT_WATCH_MS = 60_000

export interface WorktreeDeviceAnswer {
  udid: string | null
  device: SimDevice | null
  own: boolean
  sharedWith: number
  ownProblem?: string
}

export function createDevices(host: ServerPluginHost, helper: Helper, owned: Owned) {
  const states = new Map<string, string>()
  let viewers: (udid: string) => number = () => 0
  // The boot limit's checks run one at a time, server-wide; devices Trek is booting count as booted until settled.
  let roomChain: Promise<void> = Promise.resolve()
  const starting = new Map<string, symbol>()
  /** When an agent last sent input to each device (S4): the boot limit counts it as watched for a while */
  const agentInputAt = new Map<string, number>()
  helper.onEvent((e) => {
    if (e.event !== 'deviceState' || typeof e.udid !== 'string' || typeof e.state !== 'string') return
    states.set(e.udid, e.state)
    host.emitAll('device', { udid: e.udid, state: e.state })
  })
  helper.onRestart(() => states.clear())
  // Which own-ons each list was asked after: a device made after the list was asked for (an own-on racing it) isn't
  // missing from it. Records read from devices.json are generation 0.
  let generation = 0
  const madeAt = new Map<string, number>()
  const askedAt = new WeakMap<readonly SimDevice[], number>()
  const list = async (): Promise<SimDevice[]> => {
    const asked = generation
    const { devices } = await viaHelper(() => helper.request('list', {}))
    if (!Array.isArray(devices)) throw pluginError('TOOL_ERROR', 'trek-sim sent a bad device list', { reason: 'failed' })
    for (const d of devices as SimDevice[]) {
      states.set(d.udid, d.state)
      if (owned.byUdid(d.udid)) d.owned = true
    }
    askedAt.set(devices, asked)
    return devices
  }

  /** The worktree, checked, with the plugin on for its project */
  const checked = async (projectId: unknown, worktreeId: unknown): Promise<PluginWorktree> => {
    const wt = await host.checkedWorktree(projectId, worktreeId)
    // Core doesn't gate plugin methods by project: the switch is checked here, before any helper call.
    if (!host.isEnabled(projectId as string)) throw pluginError('TOOL_ERROR', 'The iOS Simulator plugin is off for this project', { reason: 'off' })
    return wt
  }
  const projectDeviceUdid = (projectId: string, repoId: string): string | undefined => {
    const udid = host.repoSettings(projectId, repoId).projectDevice
    return typeof udid === 'string' && udid !== '' ? udid : undefined
  }
  /** Drops a record (the device itself is left alone) */
  const forget = (udid: string): void => {
    owned.remove(udid)
    madeAt.delete(udid)
  }
  /** Some repository's project device in the project: never deleted, whatever a record says */
  /**
   * Some repository's project device, in `projectId` or any project a record belongs to (the server has no list of
   * projects for a plugin): never deleted or shut down by the limit, whatever a record says.
   */
  const isProjectDevice = (projectId: string, udid: string): boolean => {
    const projects = new Set([projectId, ...owned.all().map((r) => r.projectId)])
    for (const p of projects) {
      let repos
      try {
        repos = host.repos(p)
      } catch (err) {
        // A project that is gone has no project devices.
        if ((err as { code?: string }).code === 'NOT_FOUND') continue
        throw err
      }
      if (repos.some((r) => projectDeviceUdid(p, r.id) === udid)) return true
    }
    return false
  }
  const ownRecord = (projectId: string, wt: PluginWorktree) => (wt.branch ? owned.find(projectId, wt.repoId, wt.branch) : undefined)

  /**
   * The worktree's own device from `listed`. A recorded device the helper no longer lists was deleted outside Trek: its
   * record is dropped and the worktree is back on the project device.
   */
  const ownOf = (projectId: string, wt: PluginWorktree, listed: readonly SimDevice[]): SimDevice | undefined => {
    const record = ownRecord(projectId, wt)
    if (!record) return undefined
    const device = listed.find((d) => d.udid === record.udid)
    if (device) return device
    const asked = askedAt.get(listed)
    if (asked === undefined || (madeAt.get(record.udid) ?? 0) > asked) return undefined
    forget(record.udid)
    host.log.info(`[sim] the own simulator ${record.name} (${record.udid}) is gone; ${record.branch} is back on the project device`)
    host.emit(projectId, 'owned', { projectId, worktreeId: wt.id })
    return undefined
  }

  /** What sim.worktreeDevice answers */
  const describe = async (projectId: unknown, worktreeId: unknown): Promise<WorktreeDeviceAnswer> => {
    const wt = await checked(projectId, worktreeId)
    const pid = projectId as string
    const pdUdid = projectDeviceUdid(pid, wt.repoId)
    // No helper call when there is nothing to look up.
    const listed = ownRecord(pid, wt) || pdUdid ? await list() : []
    const own = ownOf(pid, wt, listed)
    const projectDevice = pdUdid ? listed.find((d) => d.udid === pdUdid) : undefined
    const device = own ?? projectDevice ?? null
    // Another worktree counts unless it has an own device the helper lists (a gone one is back on the project device).
    const onOwn = (w: PluginWorktree): boolean => {
      const r = w.branch ? owned.find(pid, w.repoId, w.branch) : undefined
      return !!r && listed.some((d) => d.udid === r.udid)
    }
    const sharedWith = own || !projectDevice ? 0 : host.worktrees(pid).filter((w) =>
      w.present && w.repoId === wt.repoId && w.id !== wt.id && !onOwn(w)).length
    const ownProblem = !wt.branch ? NEEDS_BRANCH : !own && !projectDevice ? CHOOSE_FIRST : undefined
    return { udid: device?.udid ?? null, device, own: !!own, sharedWith, ...(ownProblem ? { ownProblem } : {}) }
  }

  // Own-device changes run one at a time per project + repository + branch (setOwn, and the lifecycle and sweep through
  // withKey): two concurrent ons make one device, two offs one delete. A failed call doesn't wedge the chain. Not
  // serialized against boot/shutdown of the same udid: a delete during a boot is the helper's to refuse or finish.
  const chains = new Map<string, Promise<unknown>>()
  const withKey = <T>(projectId: string, repoId: string, branch: string, fn: () => Promise<T>): Promise<T> => {
    const key = `${projectId}\0${repoId}\0${branch}`
    const run = (chains.get(key) ?? Promise.resolve()).then(fn)
    const tail = run.catch(() => {})
    chains.set(key, tail)
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key) })
    return run
  }

  /**
   * Deletes a recorded own device and forgets it. Only ever a record's udid, and never a repository's project device
   * (that record is just forgotten). NOT_FOUND: already gone, which is what was asked; any other failure throws and
   * keeps the record. Call it inside withKey for the record's key.
   */
  const deleteOwn = async (record: OwnRecord): Promise<void> => {
    if (isProjectDevice(record.projectId, record.udid)) {
      host.log.warn(`[sim] ${record.name} (${record.udid}) is a project device now; Trek forgets it as ${record.branch}'s own simulator but won't delete it`)
      forget(record.udid)
      return
    }
    await viaHelper(() => helper.request('delete', { udid: record.udid }).catch((err: { code?: string }) => {
      if (err?.code !== 'NOT_FOUND') throw err
    }))
    states.delete(record.udid)
    forget(record.udid)
  }

  return {
    list,
    /** The device a worktree uses: its own one, else its repository's project device, checked against the helper's list */
    async forWorktree(projectId: unknown, worktreeId: unknown): Promise<{ device: SimDevice; own: boolean }> {
      const wt = await checked(projectId, worktreeId)
      const pid = projectId as string
      const udid = projectDeviceUdid(pid, wt.repoId)
      if (!ownRecord(pid, wt) && !udid) throw pluginError('NOT_FOUND', 'No simulator is chosen for this repository', { reason: 'no-device' })
      const listed = await list()
      const own = ownOf(pid, wt, listed)
      if (own) return { device: own, own: true }
      if (!udid) throw pluginError('NOT_FOUND', 'No simulator is chosen for this repository', { reason: 'no-device' })
      const device = listed.find((d) => d.udid === udid)
      if (!device) throw pluginError('NOT_FOUND', 'The chosen simulator no longer exists', { reason: 'no-device' })
      return { device, own: false }
    },
    describe,
    /** Turns the worktree's own simulator on (a fresh device like the project device) or off (deletes it); idempotent */
    async setOwn(projectId: unknown, worktreeId: unknown, on: unknown): Promise<WorktreeDeviceAnswer> {
      if (typeof on !== 'boolean') throw pluginError('BAD_REQUEST', 'own must be true or false')
      const wt = await checked(projectId, worktreeId)
      const pid = projectId as string
      const branch = wt.branch
      if (!branch) {
        if (on) throw pluginError('CONFLICT', NEEDS_BRANCH, { reason: 'no-branch' })
        return describe(projectId, worktreeId)
      }
      await withKey(pid, wt.repoId, branch, async () => {
        if (on) {
          // Not while core holds the worktree for a remove, move or promote: its teardown plan is being made or run.
          const held = host.busyWorktrees().find((b) => b.projectId === pid && b.worktree.id === wt.id)
          if (held) throw pluginError('CONFLICT', held.reason, { reason: 'busy' })
          const listed = await list()
          if (ownOf(pid, wt, listed)) return
          const pdUdid = projectDeviceUdid(pid, wt.repoId)
          const from = pdUdid ? listed.find((d) => d.udid === pdUdid) : undefined
          if (!from) throw pluginError('NOT_FOUND', CHOOSE_FIRST, { reason: 'no-device' })
          const repoName = host.repos(pid).find((r) => r.id === wt.repoId)?.name ?? basename(wt.repoPath)
          const name = ownName(repoName, branch)
          // A failed or timed-out create may still have made the device; it isn't recorded, so Trek never deletes it.
          const strayNote = (why: string): void =>
            host.log.warn(`[sim] creating ${name} for ${branch} failed (${why}); it may have been made; Trek won't delete it`)
          let device: unknown
          try {
            ;({ device } = await viaHelper(() => helper.request('create', { fromUdid: from.udid, name })))
          } catch (err) {
            strayNote(err instanceof Error ? err.message : String(err))
            throw err
          }
          const udid = (device as { udid?: unknown } | undefined)?.udid
          if (typeof udid !== 'string' || udid === '') {
            strayNote('trek-sim sent a bad device')
            throw pluginError('TOOL_ERROR', 'trek-sim sent a bad device', { reason: 'failed' })
          }
          madeAt.set(udid, ++generation)
          owned.add({ udid, projectId: pid, repoId: wt.repoId, branch, name, worktreeId: wt.id })
          host.emit(pid, 'owned', { projectId: pid, worktreeId: wt.id })
          return
        }
        const record = owned.find(pid, wt.repoId, branch)
        if (!record) return
        await deleteOwn(record)
        host.emit(pid, 'owned', { projectId: pid, worktreeId: wt.id })
      })
      return describe(projectId, worktreeId)
    },
    withKey,
    deleteOwn,
    forget,
    isProjectDevice,
    /** Where the viewer counts come from (/sim/stream's, once it exists; a test's override) */
    setViewers(fn: (udid: string) => number): void { viewers = fn },
    /**
     * Before Trek boots `udid`: an own device past the boot limit shuts down (never deletes) the other booted or
     * booting own devices, ones nobody is watching first (an agent's input in the last minute counts as watching),
     * then the least recently used. Project devices aren't counted
     * or shut down. A failed shutdown is logged and the boot goes on. Devices booted outside Trek count when listed
     * booted; the limit is only enforced here, at Trek's own boots. One check at a time, server-wide; a device Trek is
     * booting counts until its boot settles: call the returned `settled` when it does.
     */
    async ensureRoom(udid: string): Promise<() => void> {
      if (!owned.byUdid(udid)) return () => {}
      const run = roomChain.then(async () => {
        owned.touch(udid)
        const listed = await list()
        const booted = owned.all().filter((r) => r.udid !== udid && !isProjectDevice(r.projectId, r.udid) &&
          (starting.has(r.udid) || listed.some((d) => d.udid === r.udid && (d.state === 'booted' || d.state === 'booting'))))
        const at = Date.now()
        const watched = (u: string): number => (viewers(u) > 0 || at - (agentInputAt.get(u) ?? -Infinity) < AGENT_WATCH_MS ? 1 : 0)
        const order = [...booted].sort((a, b) => watched(a.udid) - watched(b.udid) || a.lastUsed - b.lastUsed)
        const limit = owned.bootLimit()
        for (const r of order.slice(0, Math.max(0, booted.length - (limit - 1)))) {
          try {
            await viaHelper(() => helper.request('shutdown', { udid: r.udid }))
            host.log.info(`[sim] boot limit ${limit}: shut down ${r.name} (${r.udid})`)
          } catch (err) {
            host.log.warn(`[sim] boot limit ${limit}: couldn't shut down ${r.name} (${r.udid}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        const mark = Symbol(udid)
        starting.set(udid, mark)
        return () => { if (starting.get(udid) === mark) starting.delete(udid) }
      })
      roomChain = run.then(() => {}, () => {})
      return run
    },
    bootLimit: (): number => owned.bootLimit(),
    setBootLimit(n: unknown): number {
      let limit: number
      try { limit = owned.setBootLimit(n) } catch (err) { throw pluginError('BAD_REQUEST', (err as Error).message) }
      host.changed()
      return limit
    },
    /** A viewer opened an own device's stream, or an agent used it (S4) */
    touch: (udid: string): void => owned.touch(udid),
    /** An agent sent input to the device (S4): watched, for the boot limit, for the next minute; and used */
    agentInput(udid: string): void {
      agentInputAt.set(udid, Date.now())
      owned.touch(udid)
    },
    /** The last state seen (kept for S1b and tests) */
    state: (udid: string): string | undefined => states.get(udid)
  }
}

/** A helper call with its errors as plugin errors */
export async function viaHelper<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    const code = (err as { code?: string }).code
    const message = err instanceof Error ? err.message : String(err)
    if (code === 'UNAVAILABLE') throw pluginError('TOOL_ERROR', message, { reason: 'unavailable' })
    if (code === 'NOT_FOUND') throw pluginError('NOT_FOUND', message, { reason: 'no-device' })
    if (code === 'BAD_STATE') throw pluginError('CONFLICT', message, { reason: 'bad-state' })
    throw pluginError('TOOL_ERROR', message, { reason: code === 'TIMEOUT' ? 'timeout' : 'failed' })
  }
}

export type Devices = ReturnType<typeof createDevices>
