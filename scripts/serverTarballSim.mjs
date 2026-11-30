// scripts/serverTarballSim.mjs — trek-sim (the iOS Simulator plugin's helper) in the macOS server tarballs: the
// checks scripts/package-server.mjs runs on `--sim <path>` and scripts/server-tarball-smoke.mjs runs on the unpacked
// bin/trek-sim. trek-sim is arm64 only: Xcode 27, whose CoreSimulator/SimulatorKit it loads, runs only on Apple
// silicon. So only the darwin-arm64 tarball carries it; the darwin-x64 one (and Linux's, and Windows') has none.
//
// The release workflow builds, signs (Developer ID, hardened runtime, build/entitlements.trek-sim.plist) and
// notarizes trek-sim once; package-server copies those exact bytes and never re-signs them.
import { spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, copyFileSync, statSync } from 'node:fs'

/** The target a tarball carries trek-sim for: the platform and arch it is packaged on (and for). */
export const simTarget = (platform, arch) => platform === 'darwin' && arch === 'arm64'

/** Why `--sim` is refused for this target, or null when it is the darwin-arm64 tarball. */
export function simRefusal(platform, arch) {
  if (platform !== 'darwin') return '--sim is for macOS server tarballs only'
  if (arch !== 'arm64') return '--sim is for the darwin-arm64 tarball only: trek-sim needs Xcode 27, which runs only on Apple silicon'
  return null
}

/** `lipo -archs` of a Mach-O: its architectures, or null when lipo can't read it (not a Mach-O). */
export function machoArchs(path) {
  const r = spawnSync('lipo', ['-archs', path], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim().split(/\s+/).filter(Boolean) : null
}

/**
 * Why `path` is no trek-sim for the tarball, or null when it is a file, executable, and an arm64-only Mach-O.
 * `archs` reads its architectures (lipo by default; tests pass their own).
 */
export function simBinaryProblem(path, { archs = machoArchs } = {}) {
  let stat
  try {
    stat = statSync(path)
  } catch {
    return `${path} is missing`
  }
  if (!stat.isFile()) return `${path} is not a file`
  try {
    accessSync(path, constants.X_OK)
  } catch {
    return `${path} is not executable`
  }
  const found = archs(path)
  if (!found) return `${path} is not a Mach-O (lipo -archs could not read it)`
  if (found.join(' ') !== 'arm64') return `${path} is ${found.join(' ')}, not arm64 only (\`npm run sim:build\` on Apple silicon builds it)`
  return null
}

/**
 * Why trek-sim's signature won't do for a release (package-server --sign), or null: `codesign --verify --strict`
 * passes, it is signed with a Developer ID Application certificate (ad-hoc won't do) and carries the hardened runtime
 * (notarization needs both). It only reads signatures: no identity, no keychain. `codesign` runs the tool (tests pass
 * their own).
 */
export function simSignatureProblem(path, { codesign = runCodesign } = {}) {
  const verify = codesign(['--verify', '--strict', '--verbose=2', path])
  if (verify.status !== 0) return `${path} fails codesign --verify --strict:\n${verify.stderr.trim()}`
  const details = codesign(['-dv', '--verbose=4', path])
  if (details.status !== 0) return `codesign -dv ${path} failed:\n${details.stderr.trim()}`
  if (!/^Authority=Developer ID Application/m.test(details.stderr)) return `${path} is not signed with a Developer ID Application certificate (ad-hoc or another kind won't do for a release)`
  if (!/flags=0x\w*\(.*runtime.*\)/.test(details.stderr)) return `${path} is not signed with the hardened runtime (codesign -dv shows no runtime flag)`
  return null
}

const runCodesign = (args) => {
  const r = spawnSync('codesign', args, { encoding: 'utf8' })
  return { status: r.status, stderr: r.stderr ?? '' }
}

/**
 * Copies trek-sim into the tarball's folder byte for byte (its signature and notarization cover those bytes; nothing
 * re-signs it), as a regular file with mode 0755 even when `from` is a symlink (cpSync would copy the link itself,
 * dangling once tarred).
 */
export function copySim(from, to) {
  copyFileSync(from, to)
  chmodSync(to, 0o755)
}

/** The warning package-server prints once for a darwin-arm64 tarball built without `--sim`. */
export const NO_SIM_WARNING = 'no trek-sim (--sim): the iOS Simulator plugin will say it isn\'t installed'
