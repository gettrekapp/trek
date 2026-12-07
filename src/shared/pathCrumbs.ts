// A path as breadcrumbs (the Add repository folder browser): each part with the path up to it.
// Read by its own form, as pathName.ts does: the server may be on another platform than the client.
import { isWindowsPath } from './pathName.ts'

export interface PathCrumb {
  label: string
  path: string
}

/** `/a/b` → `/`, `a`, `b`; `C:\a` → `C:\`, `a`; `\\srv\share\a` → `\\srv\share\`, `a`. */
export function pathCrumbs(path: string): PathCrumb[] {
  if (isWindowsPath(path)) {
    const sep = path.includes('\\') ? '\\' : '/'
    const unc = /^\\\\([^\\/]+)[\\/]([^\\/]+)[\\/]?/.exec(path)
    const root = unc ? `\\\\${unc[1]}\\${unc[2]}\\` : path.slice(0, 2) + sep
    const rest = path.slice(unc ? unc[0].length : 3).split(/[\\/]+/).filter(Boolean)
    const crumbs: PathCrumb[] = [{ label: root, path: root }]
    let at = root
    for (const part of rest) {
      at = at.endsWith(sep) ? at + part : at + sep + part
      crumbs.push({ label: part, path: at })
    }
    return crumbs
  }
  const crumbs: PathCrumb[] = [{ label: '/', path: '/' }]
  let at = ''
  for (const part of path.split('/').filter(Boolean)) {
    at += '/' + part
    crumbs.push({ label: part, path: at })
  }
  return crumbs
}
