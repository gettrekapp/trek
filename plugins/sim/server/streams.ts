// /sim/stream (placeholder until Task 10).
import type { ServerPluginHost } from '../../../src/shared/plugins/server.ts'
import type { Devices } from './devices.ts'
import type { Helper } from './helper.ts'

export function createStreams(_host: ServerPluginHost, _helper: Helper, _devices: Devices) {
  return {
    accept: (socket: { close(code: number, reason?: string): void }): void => socket.close(4005, 'not yet'),
    closeAll(): void {}
  }
}
