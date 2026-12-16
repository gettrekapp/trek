// The stack / docker panel's links, and on a remote server (spec 2026-12-16): Forward ports, Stop, Retry, and a
// port's problem next to its link. Where forwarding isn't available the links are the plain ones they always were.
import { Fragment } from 'react'
import type { TunnelPort } from '../../../shared/tunnel'
import { portList, unlinkedProblems } from '../portForwardStates.ts'
import type { PortForward } from '../usePortForward'

interface Props {
  /** label + url per link, and the port it needs */
  links: { label: string; url: string; port: number }[]
  /** every port to forward (the stack block, or the compose ports) */
  ports: TunnelPort[]
  pf: PortForward
  /** Shown after the links (the stack's logins, "opens on <worker>") */
  children?: React.ReactNode
}

// window.open goes where a target=_blank link goes: main's window-open handler opens it in the browser.
const openUrl = (url: string): void => void window.open(url, '_blank', 'noreferrer')

export function ForwardedLinks({ links, ports, pf, children }: Props): React.JSX.Element {
  const all = ports.map((p) => p.port)
  // A link whose port forwards opens. Otherwise forward the lot (a retry for this port too: main keeps the ports
  // already forwarding), then open it if its port now listens; if not, its message shows beside it.
  const open = async (url: string, port: number): Promise<void> => {
    if (pf.states[port]?.state === 'forwarding') return openUrl(url)
    const states = await pf.forward(all.length > 0 ? all : [port])
    if (states[port]?.state === 'forwarding') openUrl(url)
  }
  const forwardingPorts = Object.values(pf.states)
    .filter((s) => s.state === 'forwarding')
    .map((s) => s.port)
  const problems = Object.values(pf.states).some((s) => s.state !== 'forwarding')
  const linked = links.map((l) => l.port)
  const button = (label: string, onClick: () => void): React.JSX.Element => (
    <button type="button" disabled={pf.pending} aria-busy={pf.pending} onClick={onClick}>
      {label}
    </button>
  )
  return (
    <div className="env-links stack-links">
      {links.map((l) => {
        const s = pf.available ? pf.states[l.port] : undefined
        return (
          <Fragment key={`${l.label}:${l.port}`}>
            <a
              href={l.url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                if (!pf.available) return
                e.preventDefault()
                if (!pf.pending) void open(l.url, l.port)
              }}
            >
              {l.label} {l.url.replace('http://', '')}
            </a>
            {s && s.state !== 'forwarding' && <span className="error-text forward-error">{s.message}</span>}
          </Fragment>
        )
      })}
      {children}
      {pf.available && pf.forwarding && (
        <span className="muted">
          Forwarding {portList(forwardingPorts)} → {pf.serverName}
        </span>
      )}
      {pf.available &&
        unlinkedProblems(pf.states, linked).map((m) => (
          <span key={m} className="error-text forward-error">
            {m}
          </span>
        ))}
      {/* Stop whenever main holds this panel's forward (a token refusal leaves ports bound with none forwarding) */}
      {pf.available && pf.holding && (
        <>
          {problems && all.length > 0 && button('Retry', () => void pf.forward(all))}
          {button('Stop', pf.stop)}
        </>
      )}
      {pf.available && !pf.holding && all.length > 0 && button('Forward ports', () => void pf.forward(all))}
      {pf.available && pf.error && <span className="error-text forward-error">{pf.error}</span>}
    </div>
  )
}
