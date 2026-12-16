// Remote stack port forwarding (spec 2026-12-16): the panel's per-port view of a forward, merged from main's
// events. Pure, so node tests load it without the hook's React and store imports.
import type { TunnelPort } from '../../shared/tunnel'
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

/** The docker panel's compose ports, and how many reads in a row came back empty */
export interface PortsWatch {
  ports: TunnelPort[]
  emptyReads: number
}
export const EMPTY_PORTS_WATCH: PortsWatch = { ports: [], emptyReads: 0 }
/** Empty reads in a row before the list is taken as empty (and forwarding stops) */
const EMPTY_READS_TO_CLEAR = 2

/** After a successful `tunnel.ports` read: one empty answer (a compose restart, a docker hiccup) keeps the last list */
export function afterPortsRead(prev: PortsWatch, read: TunnelPort[]): PortsWatch {
  if (read.length > 0) return { ports: read, emptyReads: 0 }
  const emptyReads = prev.emptyReads + 1
  return { ports: emptyReads >= EMPTY_READS_TO_CLEAR ? [] : prev.ports, emptyReads }
}

/** The problems of ports no link shows (the stack's +2…+4), for the status line; each names its port */
export function unlinkedProblems(states: PortStates, linked: number[]): string[] {
  return Object.values(states)
    .filter((s) => s.state !== 'forwarding' && !linked.includes(s.port))
    .sort((a, b) => a.port - b.port)
    .map((s) =>
      s.state === 'forwarding' ? '' : s.message.includes(String(s.port)) ? s.message : `${s.port}: ${s.message}`
    )
}
