// The React-free part of the client plugin contract (client.ts re-exports all of it): what a plugin's client code
// can use outside a React window, as the phone app's simulator page does with the sim plugin's controller.
import type { PluginSettingValues } from './manifest.ts'

/** A worktree of the window's project as a plugin's slots see it (plugins E3) */
export interface PluginWorktree {
  /** The server's worktree id (what `worktree.*` and a plugin's own methods take); '' while the window has not mapped it yet */
  id: string
  repoId: string
  path: string
  /** Absent on a detached HEAD */
  branch?: string
  /** The ticket the branch links to (`TOW-123`), when it has one */
  ticketId?: string
  isMain: boolean
  /** Git no longer lists it on the server: nothing can run in it */
  missing: boolean
}

/** A repository of the window's project, with this plugin's settings (plugins E3) */
export interface PluginRepo {
  id: string
  name: string
  path: string
  /** This plugin's repoSettings values, a pending edit of this window included ({} when none) */
  settings: Readonly<PluginSettingValues>
  /** This plugin's branchSettings values by branch; a branch with none is left out */
  branchSettings: Readonly<Record<string, Readonly<PluginSettingValues>>>
  /** Its worktrees on the server, its main checkout among them */
  worktrees: readonly PluginWorktree[]
}

/** How a plugin stream ended */
export interface PluginStreamClose {
  code: number
  reason: string
}

/** A plugin's stream socket (`/<id>/<name>`); see ClientPluginHost.openStream */
export interface PluginStream {
  /** Text frames after the hello (JSON the plugin parses); returns the unsubscribe */
  onText(listener: (text: string) => void): () => void
  /** Binary frames, one per message; returns the unsubscribe */
  onBinary(listener: (data: Uint8Array) => void): () => void
  /**
   * Fires once. code 4100 = this server has no such stream (it answered the hello with `welcome`). 4101 = refused
   * before it opened (no connection to the server in this window, too many streams, a bad path), the plugin was
   * turned off (reason 'plugin turned off'), or the desktop relay stopped a stream whose renderer wasn't reading
   * (reason 'renderer not reading': retry). A socket that never opened, a network drop or a server restart arrives
   * as 1006 / 1001 / 1012 (the desktop relay reports 1012 when the server entry is removed or re-pointed): retry
   * with a back-off, and open a new stream when the host reports a change (onChanged, which a reconnect fires).
   * Otherwise the server's own close code.
   */
  onClose(listener: (close: PluginStreamClose) => void): () => void
  /**
   * Sends a text frame to the plugin's stream (UTF-8, at most 64 KiB; the transport drops a larger one). A no-op
   * until the stream is open and after it closed.
   */
  send(text: string): void
  close(): void
}

/** ClientPluginHost's members that need no React */
export interface PluginHostCore {
  /** The window's project */
  readonly projectId: string
  /** `<id>.<method>` on the window's server; `timeoutMs` for a long one (plugins E3; the default is a minute) */
  request<T = unknown>(method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<T>
  /**
   * Opens this plugin's stream `/<id>/<name>` on the window's server (S1b-1). Reaches only this plugin's own
   * endpoint; the host sends the hello itself. When the plugin is turned off the stream closes with
   * `{code: 4101, reason: 'plugin turned off'}`; when the window's project or server changes it is closed silently
   * (no close event: the plugin's components unmount with the window's project).
   */
  openStream(name: string, query: Record<string, string>): PluginStream
  /** The window's project's repositories with this plugin's settings (plugins E3); [] before the project is in. The same array until it changes. */
  repos(): readonly PluginRepo[]
  /** Called when repos() may have changed; returns the unsubscribe */
  onReposChanged(listener: () => void): () => void
}
