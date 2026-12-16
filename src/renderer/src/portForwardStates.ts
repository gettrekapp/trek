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

/** "41000–41005" for a run of ports, "3000, 8080" for scattered ones, one port alone; '' for none */
export const portList = (ports: number[]): string => {
  const sorted = [...new Set(ports)].sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  if (sorted.length === 1) return String(sorted[0])
  const run = sorted.every((p, i) => i === 0 || p === sorted[i - 1] + 1)
  return run ? `${sorted[0]}–${sorted[sorted.length - 1]}` : sorted.join(', ')
}
