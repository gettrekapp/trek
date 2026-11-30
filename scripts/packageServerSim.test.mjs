// scripts/packageServerSim.test.mjs — trek-sim in the server tarballs (scripts/serverTarballSim.mjs): which target
// takes `--sim`, what a trek-sim must be, and package-server's and the tarball smoke's refusals. Packaging a whole
// tarball needs server/dist and npm (network); the local check in the plan does that by hand.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NO_SIM_WARNING, copySim, machoArchs, simBinaryProblem, simRefusal, simSignatureProblem, simTarget } from './serverTarballSim.mjs'
import { darwinArm64Only, posixOnly, removeDir } from './testPlatform.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'trek-package-sim-'))
test.after(() => removeDir(tmp))

/** A file in the temp folder, with the given mode. */
function file(name, mode = 0o755, body = 'not really a Mach-O\n') {
  const path = join(tmp, name)
  writeFileSync(path, body)
  chmodSync(path, mode)
  return path
}

test('simTarget/simRefusal: only darwin-arm64 takes --sim, and the refusal says why', () => {
  assert.equal(simTarget('darwin', 'arm64'), true)
  for (const [p, a] of [['darwin', 'x64'], ['linux', 'arm64'], ['linux', 'x64'], ['win32', 'x64']]) assert.equal(simTarget(p, a), false, `${p}-${a}`)
  assert.equal(simRefusal('darwin', 'arm64'), null)
  assert.match(simRefusal('darwin', 'x64'), /darwin-arm64 tarball only.*Xcode 27.*Apple silicon/)
  assert.equal(simRefusal('linux', 'arm64'), '--sim is for macOS server tarballs only')
  assert.equal(simRefusal('win32', 'x64'), '--sim is for macOS server tarballs only')
})

test('simBinaryProblem: missing, a folder, or not a Mach-O is refused', () => {
  const archs = () => ['arm64']
  assert.match(simBinaryProblem(join(tmp, 'nope'), { archs }), /is missing$/)
  const folder = join(tmp, 'folder')
  mkdirSync(folder)
  assert.match(simBinaryProblem(folder, { archs }), /is not a file$/)
  assert.match(simBinaryProblem(file('text'), { archs: () => null }), /is not a Mach-O/)
})

test('simBinaryProblem: not executable is refused', { skip: posixOnly('execute bits') }, () => {
  assert.match(simBinaryProblem(file('plain', 0o644), { archs: () => ['arm64'] }), /is not executable$/)
})

test('simBinaryProblem: only an arm64-only Mach-O will do', () => {
  const path = file('macho')
  assert.equal(simBinaryProblem(path, { archs: () => ['arm64'] }), null)
  assert.match(simBinaryProblem(path, { archs: () => ['x86_64', 'arm64'] }), /is x86_64 arm64, not arm64 only/)
  assert.match(simBinaryProblem(path, { archs: () => ['x86_64'] }), /is x86_64, not arm64 only/)
  assert.match(simBinaryProblem(path, { archs: () => ['arm64e'] }), /is arm64e, not arm64 only/)
})

test('simSignatureProblem: a release needs codesign --verify --strict, Developer ID and the hardened runtime', () => {
  const DEV_ID = 'Authority=Developer ID Application: Example (TEAM123456)\nAuthority=Developer ID Certification Authority\n'
  const codesign = (verify, flags, authority = DEV_ID) => (args) =>
    args[0] === '--verify'
      ? { status: verify ? 0 : 1, stderr: verify ? 'valid on disk' : 'code object is not signed at all' }
      : { status: 0, stderr: `CodeDirectory v=20500 size=1 flags=${flags} hashes=1+7\n${authority}` }
  assert.equal(simSignatureProblem('/x/trek-sim', { codesign: codesign(true, '0x10000(runtime)') }), null)
  assert.match(simSignatureProblem('/x/trek-sim', { codesign: codesign(false, '0x10000(runtime)') }), /fails codesign --verify --strict:\ncode object is not signed/)
  // Ad-hoc (no Authority lines), even with the hardened runtime, or another kind of certificate: not a release.
  assert.match(simSignatureProblem('/x/trek-sim', { codesign: codesign(true, '0x10002(adhoc,runtime)', 'Signature=adhoc\n') }), /not signed with a Developer ID Application certificate/)
  assert.match(simSignatureProblem('/x/trek-sim', { codesign: codesign(true, '0x10000(runtime)', 'Authority=Apple Development: someone (ABC)\n') }), /not signed with a Developer ID Application certificate/)
  assert.match(simSignatureProblem('/x/trek-sim', { codesign: codesign(true, '0x0(none)') }), /not signed with the hardened runtime/)
})

test('copySim: a regular, executable file with the same bytes, even from a symlink', { skip: posixOnly('symlinks and execute bits') }, () => {
  const real = file('real-trek-sim', 0o700, 'trek-sim bytes\n')
  const link = join(tmp, 'linked-trek-sim')
  symlinkSync(real, link)
  // package-server validates what the link points at, and copies that.
  assert.equal(simBinaryProblem(link, { archs: () => ['arm64'] }), null)
  const copy = join(tmp, 'copied-trek-sim')
  copySim(link, copy)
  assert.equal(lstatSync(copy).isFile(), true)
  assert.equal(lstatSync(copy).isSymbolicLink(), false)
  assert.equal(statSync(copy).mode & 0o777, 0o755)
  assert.equal(readFileSync(copy, 'utf8'), 'trek-sim bytes\n')
})

test('package-server refuses a --sim it cannot ship, before it packages anything', () => {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'package-server.mjs'), '--out', join(tmp, 'out'), '--sim', join(tmp, 'missing-trek-sim')], { encoding: 'utf8' })
  assert.equal(r.status, 1, r.stderr)
  const expected = simRefusal(process.platform, process.arch) ?? `--sim: ${join(tmp, 'missing-trek-sim')} is missing`
  assert.equal(r.stderr.trim(), `package-server: ${expected}`)
  assert.doesNotMatch(r.stderr, new RegExp(NO_SIM_WARNING.replace(/[()]/g, '\\$&')))
})

test('the tarball smoke refuses --expect-sim for a tarball that never carries trek-sim', () => {
  for (const target of ['darwin-x64', 'linux-arm64']) {
    const tarball = file(`trek-server-9.9.9-${target}.tar.gz`, 0o644, '')
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'server-tarball-smoke.mjs'), '--expect-sim', tarball], { encoding: 'utf8' })
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /--expect-sim is for the darwin-arm64 tarball/)
  }
})

test('real Mach-Os: lipo says what an arm64 build and a universal one are', { skip: darwinArm64Only('lipo and an arm64 compiler') }, () => {
  const src = join(tmp, 'main.c')
  writeFileSync(src, 'int main(void) { return 0; }\n')
  const thin = join(tmp, 'thin')
  const cc = spawnSync('cc', ['-arch', 'arm64', '-o', thin, src], { encoding: 'utf8' })
  assert.equal(cc.status, 0, cc.stderr)
  assert.deepEqual(machoArchs(thin), ['arm64'])
  assert.equal(simBinaryProblem(thin), null)
  // /usr/bin/true is a universal (x86_64 + arm64e) system binary.
  const universal = join(tmp, 'universal')
  copyFileSync('/usr/bin/true', universal)
  assert.match(simBinaryProblem(universal), /not arm64 only/)
  assert.match(simBinaryProblem(file('script.sh', 0o755, '#!/bin/sh\n')), /is not a Mach-O/)
})

test('real signatures: ad-hoc never passes the release check, with or without the hardened runtime', { skip: darwinArm64Only('codesign') }, () => {
  const src = join(tmp, 'sig.c')
  writeFileSync(src, 'int main(void) { return 0; }\n')
  const plain = join(tmp, 'sig-plain')
  const hardened = join(tmp, 'sig-hardened')
  for (const out of [plain, hardened]) assert.equal(spawnSync('cc', ['-arch', 'arm64', '-o', out, src]).status, 0)
  // Ad-hoc (`-s -`): no identity, no keychain.
  assert.equal(spawnSync('codesign', ['--force', '-s', '-', plain]).status, 0)
  const entitlements = join(root, 'build', 'entitlements.trek-sim.plist')
  assert.equal(spawnSync('codesign', ['--force', '-s', '-', '--options', 'runtime', '--entitlements', entitlements, hardened]).status, 0)
  assert.match(simSignatureProblem(plain), /not signed with a Developer ID Application certificate/)
  assert.match(simSignatureProblem(hardened), /not signed with a Developer ID Application certificate/)
})

test('package-server --sign checks --sim\'s signature first, and never signs anything when it fails', { skip: darwinArm64Only('codesign') }, () => {
  const src = join(tmp, 'unsigned.c')
  writeFileSync(src, 'int main(void) { return 0; }\n')
  const sim = join(tmp, 'unsigned-trek-sim') // the linker's ad-hoc signature only
  assert.equal(spawnSync('cc', ['-arch', 'arm64', '-o', sim, src]).status, 0)
  // A codesign on PATH that logs each call and refuses to sign: a call with --sign would show in the log (and fail).
  const shim = join(tmp, 'shim')
  mkdirSync(shim)
  const log = join(tmp, 'codesign.log')
  writeFileSync(log, '')
  writeFileSync(join(shim, 'codesign'), `#!/bin/sh\necho "$*" >> '${log}'\nfor a in "$@"; do [ "$a" = --sign ] && exit 99; done\nexec /usr/bin/codesign "$@"\n`, { mode: 0o755 })
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'package-server.mjs'), '--out', join(tmp, 'out-sign'), '--sign', 'Trek Test Not An Identity', '--sim', sim], {
    encoding: 'utf8',
    // No keychain to reach even if something did try: CSC_KEYCHAIN names one that doesn't exist.
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, CSC_KEYCHAIN: join(tmp, 'no-such.keychain') }
  })
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /^package-server: --sim: .* is not signed with a Developer ID Application certificate/)
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.ok(calls.length >= 1 && calls.every((c) => !/(^| )--sign( |$)/.test(c) && !/--keychain/.test(c)), calls.join('\n'))
})
