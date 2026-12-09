// A shell terminal as the server keeps it and clients list it (shell.list).

/**
 * running: its pty is up. stopped: no pty (the server restarted, its worktree unloaded, the plugin was off): showing its
 * tab starts a fresh shell, unless its worktree is unloaded (then Start does, loading it). exited: the shell ended by itself.
 */
export type ShellStatus = 'running' | 'stopped' | 'exited'

export interface ShellTerminal {
  id: string
  projectId: string
  /** null: the Global panel's */
  worktreeId: string | null
  title: string
  status: ShellStatus
  /** With 'running': the pty a client attaches */
  ptyId?: string
  /** With 'exited' */
  exitCode?: number
  createdAt: number
}

/**
 * shell.start's answer: the terminal, and with `auto` why it is still stopped. 'unloaded': its worktree is unloaded, and
 * an automatic start never loads one (that would resume the worktree's agent sessions); a start by hand does.
 */
export type ShellStartResult = ShellTerminal & { reason?: 'unloaded' }

export const MAX_TITLE = 100
/** Per project, Global ones included */
export const MAX_TERMINALS = 50
export const DEFAULT_COLS = 120
export const DEFAULT_ROWS = 30

/** "Terminal", then "Terminal 2", "Terminal 3", … : the lowest number no tab in the same place has */
export function nextTitle(taken: readonly string[]): string {
  if (!taken.includes('Terminal')) return 'Terminal'
  for (let n = 2; ; n++) if (!taken.includes(`Terminal ${n}`)) return `Terminal ${n}`
}

/** The event the server sends after any change in a project (`shell.changed`) */
export interface ShellChanged {
  projectId: string
}
