// Remote stack port forwarding (spec 2026-12-16): the panel's per-port view of a forward, merged from main's
// events. Pure, so node tests load it without the hook's React and store imports.
import type { PortForwardPortState } from '../../shared/types'

export type PortStates = Record<number, PortForwardPortState>

/** Each port an event names takes that port's new state; the others keep theirs */
export const mergePortStates = (prev: PortStates, ports: PortForwardPortState[]): PortStates => {
  const next = { ...prev }
  for (const p of ports) next[p.port] = p
  return next
}

/** Forwarding while any port still forwards */
export const isForwarding = (s: PortStates): boolean => Object.values(s).some((p) => p.state === 'forwarding')

/** After a lost connection: every port that was forwarding reads "disconnected"; the others keep their message */
export const disconnectedStates = (s: PortStates): PortStates => {
  const next: PortStates = {}
  for (const p of Object.values(s))
    next[p.port] = p.state === 'forwarding' ? { port: p.port, state: 'error', message: 'disconnected' } : p
  return next
}

/** "41000–41005", or one port alone */
export const portRange = (ports: number[]): string => {
  if (ports.length === 0) return ''
  const lo = Math.min(...ports)
  const hi = Math.max(...ports)
  return lo === hi ? String(lo) : `${lo}–${hi}`
}
