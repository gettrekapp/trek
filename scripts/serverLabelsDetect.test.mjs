// scripts/serverLabelsDetect.test.mjs — detection probes on canned output (no real commands run).
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectLabels, probeAndroidSdk, probeArch, probeDocker, probeGh, probeNode, probeOs, probeXcode } from '../server/src/serverLabels/detect.ts'

const execOf = (answers) => async (cmd, args) => {
  const key = [cmd, ...args].join(' ')
  if (!(key in answers)) throw new Error(`not found: ${key}`)
  const a = answers[key]
  if (a instanceof Error) throw a
  return a
}
const base = { exec: execOf({}), readFile: async () => { throw new Error('no file') }, exists: () => false, env: {}, homedir: '/home/u' }

test('macOS: macos + version from sw_vers', async () => {
  assert.deepEqual(await probeOs({ ...base, platform: 'darwin', exec: execOf({ 'sw_vers -productVersion': '26.1\n' }) }), ['macos', 'macos:26.1'])
  assert.deepEqual(await probeOs({ ...base, platform: 'darwin' }), ['macos'], 'sw_vers failing still says macos')
})

test('Windows: 10 or 11 by build, and the build', async () => {
  assert.deepEqual(await probeOs({ ...base, platform: 'win32', release: '10.0.19045' }), ['windows', 'windows:10', 'windows-build:19045'])
  assert.deepEqual(await probeOs({ ...base, platform: 'win32', release: '10.0.22631' }), ['windows', 'windows:11', 'windows-build:22631'])
  assert.deepEqual(await probeOs({ ...base, platform: 'win32', release: '10.0.26100' }), ['windows', 'windows:11', 'windows-build:26100'])
  assert.deepEqual(await probeOs({ ...base, platform: 'win32', release: 'weird' }), ['windows'])
})

test('Linux: distro id and version from /etc/os-release; linux alone when unreadable', async () => {
  const osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nID_LIKE=debian\n'
  assert.deepEqual(await probeOs({ ...base, platform: 'linux', readFile: async () => osRelease }), ['linux', 'ubuntu', 'ubuntu:24.04'])
  assert.deepEqual(await probeOs({ ...base, platform: 'linux', readFile: async () => 'ID=arch\n' }), ['linux', 'arch'])
  assert.deepEqual(await probeOs({ ...base, platform: 'linux' }), ['linux'])
  assert.deepEqual(await probeOs({ ...base, platform: 'linux', readFile: async () => 'ID="Bad Id"\n' }), ['linux'], 'an id that is no label is left out')
})

test('arch: arm64 and x64 as is', () => {
  assert.deepEqual(probeArch('arm64'), ['arm64'])
  assert.deepEqual(probeArch('x64'), ['x64'])
})

test('Xcode: macOS only, first line of xcodebuild -version', async () => {
  const exec = execOf({ 'xcodebuild -version': 'Xcode 27.2\nBuild version 18C5045a\n' })
  assert.deepEqual(await probeXcode({ ...base, platform: 'darwin', exec }), ['xcode', 'xcode:27.2'])
  assert.deepEqual(await probeXcode({ ...base, platform: 'linux', exec }), [])
  assert.deepEqual(await probeXcode({ ...base, platform: 'darwin', exec: execOf({ 'xcodebuild -version': new Error('xcode-select: error: tool requires Xcode') }) }), [])
})

test('docker, node, gh versions', async () => {
  const exec = execOf({
    'docker --version': 'Docker version 27.3.1, build ce12230\n',
    'node --version': 'v22.11.0\n',
    'gh --version': 'gh version 2.63.0 (2024-11-27)\nhttps://github.com/cli/cli/releases/tag/v2.63.0\n'
  })
  assert.deepEqual(await probeDocker({ ...base, exec }), ['docker', 'docker:27.3.1'])
  assert.deepEqual(await probeNode({ ...base, exec }), ['node:22.11.0'])
  assert.deepEqual(await probeGh({ ...base, exec }), ['gh:2.63.0'])
  assert.deepEqual(await probeDocker(base), [])
  assert.deepEqual(await probeDocker({ ...base, exec: execOf({ 'docker --version': 'something else' }) }), ['docker'], 'present but unparseable: name only')
})

test('android-sdk: env var to an existing dir, or a default location', () => {
  assert.deepEqual(probeAndroidSdk({ ...base, env: { ANDROID_HOME: '/sdk' }, exists: (p) => p === '/sdk' }), ['android-sdk'])
  assert.deepEqual(probeAndroidSdk({ ...base, env: { ANDROID_HOME: '/gone' } }), [])
  assert.deepEqual(probeAndroidSdk({ ...base, platform: 'darwin', homedir: '/Users/u', exists: (p) => p === '/Users/u/Library/Android/sdk' }), ['android-sdk'])
  assert.deepEqual(probeAndroidSdk({ ...base, platform: 'linux', homedir: '/home/u', exists: (p) => p === '/home/u/Android/Sdk' }), ['android-sdk'])
})

test('detectLabels: every probe plus plugin labels, deduped; bad and failing plugin labels dropped', async () => {
  const warnings = []
  const labels = await detectLabels({
    ...base,
    platform: 'darwin',
    arch: 'arm64',
    exec: execOf({ 'sw_vers -productVersion': '26.1', 'xcodebuild -version': 'Xcode 27.2', 'node --version': 'v22.11.0' }),
    plugins: [async () => ['ios-simulator', 'Bad Label'], async () => { throw new Error('boom') }, () => ['macos']],
    warn: (m) => warnings.push(m)
  })
  assert.deepEqual(labels, ['macos', 'macos:26.1', 'arm64', 'xcode', 'xcode:27.2', 'node:22.11.0', 'ios-simulator'])
  assert.equal(warnings.length, 2)
})

test('detectLabels: a plugin that never answers is cut off by the timeout', async () => {
  const labels = await detectLabels({ ...base, platform: 'linux', arch: 'x64', timeoutMs: 20, plugins: [() => new Promise(() => {})], warn() {} })
  assert.deepEqual(labels, ['linux', 'x64'])
})

test('parsers find their line among startup-file noise', async () => {
  const noise = 'Last login: Tue Dec  9 10:00:00 on ttys001\nnvm is ready\n'
  const exec = execOf({
    'sw_vers -productVersion': `${noise}26.1\n`,
    'xcodebuild -version': `${noise}Xcode 27.2\nBuild version 18C5045a\n`,
    'node --version': `${noise}v22.11.0\n`,
    'gh --version': `${noise}gh version 2.63.0 (2024-11-27)\n`,
    'docker --version': `${noise}Docker version 27.3.1, build ce12230\n`
  })
  assert.deepEqual(await probeOs({ ...base, platform: 'darwin', exec }), ['macos', 'macos:26.1'])
  assert.deepEqual(await probeXcode({ ...base, platform: 'darwin', exec }), ['xcode', 'xcode:27.2'])
  assert.deepEqual(await probeNode({ ...base, exec }), ['node:22.11.0'])
  assert.deepEqual(await probeGh({ ...base, exec }), ['gh:2.63.0'])
  assert.deepEqual(await probeDocker({ ...base, exec }), ['docker', 'docker:27.3.1'])
})

test('Linux: single-quoted os-release values are unquoted', async () => {
  assert.deepEqual(await probeOs({ ...base, platform: 'linux', readFile: async () => "ID='arch'\n" }), ['linux', 'arch'])
})

test('a probe whose command ran but printed no version warns once', async () => {
  const warnings = []
  const exec = execOf({ 'xcodebuild -version': 'garbage\n' })
  assert.deepEqual(await probeXcode({ ...base, platform: 'darwin', exec, warn: (m) => warnings.push(m) }), ['xcode'])
  assert.deepEqual(warnings, ['[labels] xcode: could not read a version from its output'])
})
