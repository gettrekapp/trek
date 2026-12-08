import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claudeDigest } from '../plugins/claude/shared/digest.ts'

const line = (o) => JSON.stringify(o)

test('keeps prompts, assistant text and one line per tool call; drops results, thinking, meta and sidechains', () => {
  const text = [
    line({ type: 'user', message: { role: 'user', content: 'Use sqlite, not postgres: we ship one binary.' } }),
    line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'OK, switching to sqlite.' }, { type: 'tool_use', name: 'Edit', input: { file_path: '/r/src/db.ts' } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'HUGE OUTPUT' }] } }),
    line({ type: 'user', isMeta: true, message: { role: 'user', content: '<command-name>/clear</command-name>' } }),
    line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent chatter' }] } }),
    line({ type: 'summary', summary: 'x' }),
    'not json',
    ''
  ].join('\n')
  assert.equal(claudeDigest(text), [
    '## User\nUse sqlite, not postgres: we ship one binary.',
    '## Agent\nOK, switching to sqlite.\n- edit db.ts'
  ].join('\n\n'))
})

test('user content arrays keep their text blocks; consecutive agent lines merge under one heading', () => {
  const text = [
    line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Why X?' }] } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Because Y.' }] } }),
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nmore' } }] } })
  ].join('\n')
  assert.equal(claudeDigest(text), '## User\nWhy X?\n\n## Agent\nBecause Y.\n- run npm test')
})

test('empty or unreadable text gives an empty digest', () => {
  assert.equal(claudeDigest(''), '')
  assert.equal(claudeDigest('{bad\n[1,2]'), '')
})
