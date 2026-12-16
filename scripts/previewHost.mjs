// scripts/previewHost.mjs — a fake ServerPluginHost for the preview plugin's tests (hosted previews
// P2): one project 'p', repository 'r' (more with addRepo) at a real git repo in a temp dir, worktrees you add, the
// plugin's settings and secret in memory, a data folder in the temp dir, git run for real.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

export function makeHost(t, { enabled = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trek-preview-host-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repoPath = join(root, 'app')
  mkdirSync(repoPath)
  git(repoPath, 'init', '-q', '-b', 'main')
  git(repoPath, 'config', 'user.email', 't@t')
  git(repoPath, 'config', 'user.name', 't')
  writeFileSync(join(repoPath, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n    ports:\n      - "8080:80"\n')
  git(repoPath, 'add', '.')
  git(repoPath, 'commit', '-q', '-m', 'init')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { mode: 0o700 })
  const worktrees = [{ id: 'main', repoId: 'r', repoPath, path: repoPath, branch: 'main', present: true }]
  const repos = new Map([['r', repoPath]]) // repoId -> its main checkout
  const state = {
    enabled,
    repoSettings: {},
    branchSettings: {},
    secrets: new Map(),
    changed: 0,
    sessions: new Map(), // terminalId -> worktreeId | null
    checked: [], // [worktreeId, options] per checkedWorktree call
    logs: []
  }
  const notFound = (m) => Object.assign(new Error(m), { code: 'NOT_FOUND' })
  const host = {
    id: 'preview',
    secret: (name) => ({
      get: () => state.secrets.get(name) ?? null,
      set: (v) => (v === null ? state.secrets.delete(name) : state.secrets.set(name, v)),
      setIfAbsent: (v) => (state.secrets.has(name) ? false : (state.secrets.set(name, v), true))
    }),
    dataFile: (name) => join(dataDir, name),
    run: async (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: options.maxBytes ?? 16 * 1024 * 1024 }),
    isEnabled: () => state.enabled,
    changed: () => void state.changed++,
    repoSettings: () => ({ ...state.repoSettings }),
    branchSettings: (_p, _r, branch) => ({ ...(state.branchSettings[branch] ?? {}) }),
    worktrees: () => worktrees.map((w) => ({ ...w })),
    worktree: (_p, id) => {
      const w = worktrees.find((x) => x.id === id)
      if (!w) throw notFound(`no worktree ${id}`)
      return { ...w }
    },
    checkedWorktree: async (_p, id, options = {}) => {
      state.checked.push([id, { ...options }])
      const w = worktrees.find((x) => x.id === id)
      if (!w) throw notFound(`no worktree ${id}`)
      if (!w.branch) throw Object.assign(new Error('detached'), { code: 'BAD_REQUEST' })
      return { ...w }
    },
    session: (_p, terminalId) => {
      if (typeof terminalId !== 'string' || !terminalId) throw Object.assign(new Error('terminalId is required'), { code: 'BAD_REQUEST' })
      if (!state.sessions.has(terminalId)) throw notFound(`no session ${terminalId}`)
      const worktreeId = state.sessions.get(terminalId)
      return { sessionId: terminalId, global: worktreeId === null, worktreeId }
    },
    busyWorktrees: () => [],
    emit: () => 0,
    emitTo: () => {},
    log: { info: (m) => state.logs.push(['info', m]), warn: (m) => state.logs.push(['warn', m]) }
  }
  /** Adds a worktree on a new branch (a real git worktree), in repository 'r' or `repoId`; answers its row */
  const addWorktree = (branch, id = branch.replace(/[^a-z0-9]/gi, '-'), { repoId = 'r' } = {}) => {
    const path = join(root, id)
    const repo = repos.get(repoId)
    if (!repo) throw new Error(`no repository ${repoId}`)
    git(repo, 'worktree', 'add', '-q', '-b', branch, path)
    const row = { id, repoId, repoPath: repo, path, branch, present: true }
    worktrees.push(row)
    return row
  }
  /** Adds a second repository `repoId` (a real git repo named `name`) with its main checkout as worktree `${repoId}-main` */
  const addRepo = (repoId, name = repoId) => {
    const path = join(root, name)
    mkdirSync(path)
    git(path, 'init', '-q', '-b', 'main')
    git(path, 'config', 'user.email', 't@t')
    git(path, 'config', 'user.name', 't')
    writeFileSync(join(path, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n')
    git(path, 'add', '.')
    git(path, 'commit', '-q', '-m', 'init')
    repos.set(repoId, path)
    const row = { id: `${repoId}-main`, repoId, repoPath: path, path, branch: 'main', present: true }
    worktrees.push(row)
    return row
  }
  return { host, state, root, repoPath, dataDir, addWorktree, addRepo, worktrees }
}
