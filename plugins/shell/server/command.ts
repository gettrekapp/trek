// Which shell a terminal runs: the project's shellPath, else the server user's default.
import { win32 } from 'node:path'

export interface ShellLaunch {
  file: string
  args: string[]
}

/**
 * POSIX: `override` or $SHELL (else /bin/sh) as an interactive login shell (`-il`), so the user's profile runs.
 * Windows: `override` with no arguments, else pwsh.exe found on PATH, else Windows PowerShell; both with -NoLogo.
 */
export function shellCommand(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  override: string | undefined,
  isFile: (path: string) => boolean
): ShellLaunch {
  const chosen = override?.trim()
  if (platform === 'win32') {
    if (chosen) return { file: chosen, args: [] }
    const path = env.Path ?? env.PATH ?? ''
    for (const dir of path.split(';').filter(Boolean)) {
      // win32.join: Windows separators whatever OS runs the tests
      const candidate = win32.join(dir, 'pwsh.exe')
      if (isFile(candidate)) return { file: candidate, args: ['-NoLogo'] }
    }
    return { file: 'powershell.exe', args: ['-NoLogo'] }
  }
  return { file: chosen || env.SHELL || '/bin/sh', args: ['-il'] }
}
