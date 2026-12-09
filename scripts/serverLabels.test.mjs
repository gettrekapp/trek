// scripts/serverLabels.test.mjs — label syntax, custom tags, requirements and matching (server labels L).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_REQUIRES, MAX_TAGS, allLabels, compareVersions, isLabel, matches, missing, normalizeTags, osLabelOf, parseRequirement, parseRequires
} from '../src/shared/serverLabels.ts'

test('isLabel: name or name:version, lowercase, at most 64 characters', () => {
  for (const ok of ['macos', 'macos:26.1', 'xcode:27.2', 'windows-build:26100', 'gpu', 'a.b_c-d', 'node:22.11.0', 'ubuntu:24.04']) assert.ok(isLabel(ok), ok)
  for (const bad of ['', 'MacOS', 'mac os', ':1', 'x:', 'x:y:z', '-x', 'x>=1', 'a'.repeat(49), `a:${'1'.repeat(33)}`]) assert.equal(isLabel(bad), false, bad)
})

test('normalizeTags trims, lowercases, dedupes; a bad tag throws naming it; at most 32', () => {
  assert.deepEqual(normalizeTags([' GPU ', 'gpu', 'Team:Mobile']), ['gpu', 'team:mobile'])
  assert.throws(() => normalizeTags(['ok', 'not ok']), /"not ok" is not a valid tag/)
  assert.throws(() => normalizeTags('gpu'), /tags must be an array of strings/)
  assert.throws(() => normalizeTags([1]), /tags must be an array of strings/)
  assert.throws(() => normalizeTags(Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`)), /at most 32 tags/)
  assert.equal(normalizeTags(Array.from({ length: MAX_TAGS }, (_, i) => `t${i}`)).length, MAX_TAGS)
})

test('parseRequirement: any, eq, gte; null when malformed', () => {
  assert.deepEqual(parseRequirement('xcode'), { text: 'xcode', name: 'xcode', op: 'any' })
  assert.deepEqual(parseRequirement(' Xcode:27.2 '), { text: 'xcode:27.2', name: 'xcode', op: 'eq', version: '27.2' })
  assert.deepEqual(parseRequirement('xcode>=27'), { text: 'xcode>=27', name: 'xcode', op: 'gte', version: '27' })
  for (const bad of ['', 'x>=', '>=1', 'x:y:z', 'a b']) assert.equal(parseRequirement(bad), null, bad)
})

test('parseRequires: an array of up to 16 strings, deduped; errors name the bad one', () => {
  assert.deepEqual(parseRequires(['macos', 'macos']).requires.map((r) => r.text), ['macos'])
  assert.match(parseRequires(['macos', 'x>=']).error, /"x>=" is not a valid requirement/)
  assert.match(parseRequires('macos').error, /requires must be an array of strings/)
  assert.match(parseRequires(Array.from({ length: MAX_REQUIRES + 1 }, (_, i) => `r${i}`)).error, /at most 16 requirements/)
})

test('compareVersions: numeric parts as numbers, missing parts as 0, others as strings', () => {
  assert.ok(compareVersions('27.10', '27.9') > 0)
  assert.equal(compareVersions('1.0', '1'), 0)
  assert.ok(compareVersions('26', '27.0.1') < 0)
  assert.ok(compareVersions('1.b', '1.a') > 0)
})

test('matches: any, eq by whole parts, gte', () => {
  const labels = ['macos', 'macos:26.1', 'xcode', 'xcode:27.2.1', 'gpu']
  const m = (s) => matches(labels, parseRequirement(s))
  assert.ok(m('xcode'))
  assert.ok(m('xcode:27.2'))
  assert.ok(m('xcode:27.2.1'))
  assert.equal(m('xcode:27.20'), false)
  assert.equal(m('xcode:27.3'), false)
  assert.ok(m('xcode>=27'))
  assert.ok(m('macos>=26.1'))
  assert.equal(m('macos>=26.2'), false)
  assert.ok(m('gpu'))
  assert.equal(m('gpu:1'), false, 'a bare label has no version to match')
  assert.equal(m('docker'), false)
})

test('missing lists the unmet requirements, in order', () => {
  const reqs = parseRequires(['macos', 'xcode>=27', 'docker']).requires
  assert.deepEqual(missing(['macos', 'xcode:26.4'], reqs), ['xcode>=27', 'docker'])
  assert.deepEqual(missing(['macos', 'xcode:27.0', 'docker'], reqs), [])
})

test('allLabels: detected then custom, deduped; undefined is []', () => {
  assert.deepEqual(allLabels({ detected: ['macos', 'arm64'], custom: ['gpu', 'macos'] }), ['macos', 'arm64', 'gpu'])
  assert.deepEqual(allLabels(undefined), [])
})

test('osLabelOf maps process.platform', () => {
  assert.equal(osLabelOf('darwin'), 'macos')
  assert.equal(osLabelOf('win32'), 'windows')
  assert.equal(osLabelOf('linux'), 'linux')
  assert.equal(osLabelOf('freebsd'), 'freebsd')
  assert.equal(osLabelOf(undefined), undefined)
})
