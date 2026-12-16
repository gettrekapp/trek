// The stack / docker panel's links, and on a remote server (spec 2026-12-16): Forward ports, Stop, and a port's
// problem next to its link. Where forwarding isn't available the links are the plain ones they always were.
import { Fragment } from 'react'
import type { TunnelPort } from '../../../shared/tunnel'
import { portRange, type PortStates } from '../portForwardStates.ts'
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

export function ForwardedLinks({ links, ports, pf, children }: Props): React.JSX.Element {
  const all = ports.map((p) => p.port)
  // Not forwarding yet: forward the lot, then open the link once its port listens (else its message shows).
  // window.open goes where a target=_blank link goes: main's window-open handler opens it in the browser.
  const open = async (url: string, port: number): Promise<void> => {
    const states: PortStates = await pf.forward(all)
    if (states[port]?.state === 'forwarding') window.open(url, '_blank', 'noreferrer')
  }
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
                if (!pf.available || pf.forwarding) return
                e.preventDefault()
                void open(l.url, l.port)
              }}
            >
              {l.label} {l.url.replace('http://', '')}
            </a>
            {s && s.state !== 'forwarding' && <span className="error-text forward-error">{s.message}</span>}
          </Fragment>
        )
      })}
      {children}
      {pf.available &&
        (pf.forwarding ? (
          <>
            <span className="muted">
              Forwarding {portRange(all)} → {pf.serverName}
            </span>
            <button onClick={pf.stop}>Stop</button>
          </>
        ) : (
          <button disabled={all.length === 0} onClick={() => void pf.forward(all)}>
            Forward ports
          </button>
        ))}
      {pf.available && pf.error && <span className="error-text forward-error">{pf.error}</span>}
    </div>
  )
}
