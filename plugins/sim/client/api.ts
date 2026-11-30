// The sim client's typed `sim.*` requests and stream (iOS Simulator S1b-1); see plugins/sim/README.md "Wire".
import type { ClientPluginHost, PluginStream } from '../../../src/shared/plugins/client.ts'

export type SimDeviceState = 'shutdown' | 'booting' | 'booted' | 'shuttingDown' | 'unknown'

export interface SimDevice { udid: string; name: string; state: SimDeviceState | string; runtime: string; deviceType: string }
export interface SimStatus { available: boolean; problem?: string; xcodeVersion?: string; helperVersion?: string }
export interface SimWorktreeDevice { udid: string | null; device: SimDevice | null }
/** The `sim.device` event */
export interface SimDeviceEvent { udid: string; state: string }

/** sim.boot waits up to 180 s on the server: a little longer here */
export const BOOT_TIMEOUT_MS = 190_000
export const SHUTDOWN_TIMEOUT_MS = 70_000

export interface SimApi {
  status(): Promise<SimStatus>
  devices(): Promise<{ devices: SimDevice[] }>
  worktreeDevice(worktreeId: string): Promise<SimWorktreeDevice>
  boot(worktreeId: string): Promise<unknown>
  shutdown(worktreeId: string): Promise<unknown>
}

export function createSimApi(host: Pick<ClientPluginHost, 'request' | 'projectId'>): SimApi {
  const at = (worktreeId: string) => ({ projectId: host.projectId, worktreeId })
  return {
    status: () => host.request<SimStatus>('status', {}),
    devices: () => host.request<{ devices: SimDevice[] }>('devices', {}),
    worktreeDevice: (worktreeId) => host.request<SimWorktreeDevice>('worktreeDevice', at(worktreeId)),
    boot: (worktreeId) => host.request('boot', at(worktreeId), { timeoutMs: BOOT_TIMEOUT_MS }),
    shutdown: (worktreeId) => host.request('shutdown', at(worktreeId), { timeoutMs: SHUTDOWN_TIMEOUT_MS })
  }
}

/** The worktree's `/sim/stream` */
export function openSimStream(host: Pick<ClientPluginHost, 'openStream' | 'projectId'>, worktreeId: string): PluginStream {
  return host.openStream('stream', { projectId: host.projectId, worktreeId })
}

/** A rejected request's code (`TOOL_ERROR`, `NOT_FOUND`, …), when it has one */
export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** A rejected request's `details.reason` (`off`, `unavailable`, `no-device`, `bad-state`, …), when it has one */
export function errorReason(err: unknown): string | undefined {
  const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason
  return typeof reason === 'string' ? reason : undefined
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
