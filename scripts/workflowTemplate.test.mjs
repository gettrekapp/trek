// scripts/workflowTemplate.test.mjs — {{ path }} templates in workflow node fields (template.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkTemplate, renderTemplate, templatePaths } from '../src/shared/workflows/template.ts'
import { T } from '../src/shared/workflows/properties.ts'

const scope = T.object({ ticket: T.nullable(T.object({ id: T.string })), worktree: T.object({ branch: T.string, customTags: T.list(T.string) }) })

test('templatePaths', () => {
  assert.deepEqual(templatePaths('Fix {{ ticket.id }} on {{worktree.branch}}'), [['ticket', 'id'], ['worktree', 'branch']])
})

test('checkTemplate', () => {
  assert.deepEqual(checkTemplate('Fix {{ ticket.id }} ({{ worktree.customTags }})', scope), [])
  assert.deepEqual(checkTemplate('{{ ticket.title }}', scope).map((p) => p.message), ['unknown property ticket.title'])
  assert.deepEqual(checkTemplate('{{ worktree }}', scope).map((p) => p.message), ["{{ worktree }} is an object: name one of its fields"])
  assert.deepEqual(checkTemplate('Fix {{ ticket.id', scope).map((p) => p.message), ['"{{" is not closed'])
  assert.deepEqual(checkTemplate('{{ a b }}', scope).map((p) => p.message), ['{{ a b }} must be a property path like ticket.id'])
})

test('renderTemplate: lists joined, empty values refused', () => {
  const values = { ticket: { id: 'TOW-1' }, worktree: { branch: 'b', customTags: ['x', 'y'] } }
  assert.equal(renderTemplate('Fix {{ ticket.id }} ({{ worktree.customTags }})', values), 'Fix TOW-1 (x, y)')
  assert.throws(() => renderTemplate('{{ ticket.id }}', { ticket: null }), /\{\{ ticket.id \}\} is empty in this run/)
})

test('renderTemplate: numbers, booleans, non-paths, lists of objects, list fields', () => {
  assert.equal(renderTemplate('{{ n }} {{ b }}', { n: 3, b: false }), '3 false')
  assert.throws(() => renderTemplate('{{ l.length }}', { l: ['a'] }), /\{\{ l.length \}\} is empty in this run/)
  assert.throws(() => renderTemplate('{{ a b }}', {}), /\{\{ a b \}\} must be a property path like ticket.id/)
  assert.throws(() => renderTemplate('{{ x }}', { x: [{ a: 1 }] }), /\{\{ x \}\} is a list of objects/)
})

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join as joinPath } from 'node:path'
import { checkShellTemplate, renderShellCommand } from '../src/shared/workflows/template.ts'
import { commandPath } from '../src/host/commandPath.ts'

// Real shells, fixed harmless commands only: the values are what is hostile.
// The shell a Run command step gets (server/src/workflows/env.ts shellRunner): /bin/sh on POSIX
// (bash in sh mode on macOS, dash on Debian/Ubuntu), the sh on PATH on Windows (Git for Windows').
const ON_WINDOWS = process.platform === 'win32'
const shOnPath = () => {
  try {
    return commandPath('sh')
  } catch {
    return null
  }
}
const PROD_SH = ON_WINDOWS ? shOnPath() : '/bin/sh'
const runs = (shell) => shell !== null && spawnSync(shell, ['-c', ':'], { stdio: 'ignore' }).status === 0
// bash, for the assertions on bash-only syntax ($'…', <<<, $[ ]) the renderer must still place
// right when /bin/sh is bash (macOS). On Windows the bash beside that sh, never System32's WSL bash.
const BASH = (() => {
  const bash = ON_WINDOWS ? (PROD_SH && existsSync(joinPath(dirname(PROD_SH), 'bash.exe')) ? joinPath(dirname(PROD_SH), 'bash.exe') : null) : 'bash'
  return runs(bash) ? bash : null
})()
// The POSIX-portable assertions run under the production shell and, where they are installed,
// dash and bash too, so a bash-only construct shows on a Mac before it breaks Linux CI.
const POSIX_SHELLS = [...new Set([PROD_SH, ...(ON_WINDOWS ? [] : [runs('dash') ? 'dash' : null]), BASH].filter(Boolean))]
const NO_BASH = BASH ? false : 'bash is not installed: the bash-only syntax assertions need it'

// `text` rendered with `values`, run under each of `shells`: their output, which must agree.
const runUnder = (shells, text, values, cwd) => {
  assert.ok(PROD_SH !== null, 'no sh on PATH: a Run command step could not run here either')
  const { command, env } = renderShellCommand(text, values)
  let first
  for (const shell of shells) {
    let out
    try {
      out = execFileSync(shell, ['-c', command], { env: { ...process.env, ...env }, cwd, encoding: 'utf8' })
    } catch (err) {
      err.message = `${shell}: ${err.message}`
      throw err
    }
    if (first === undefined) first = out
    else assert.equal(out, first, `${shell} disagrees with ${shells[0]} on ${JSON.stringify(text)}`)
  }
  return first
}
const sh = (text, values) => runUnder(POSIX_SHELLS, text, values)

test('renderShellCommand: a bare hole is one safe argument', () => {
  for (const msg of ['$(echo INJECTED)', '; echo INJECTED', '`echo INJECTED`', 'a b  c']) {
    assert.equal(sh('printf %s {{ x }}', { x: msg }), msg)
  }
  assert.deepEqual(renderShellCommand('echo {{ x }}', { x: 'q' }), { command: 'echo "${TREK_WF_1}"', env: { TREK_WF_1: 'q' } })
})

test('renderShellCommand: a hole inside double quotes', () => {
  assert.equal(sh('printf %s "msg: {{ x }}!"', { x: '$(echo INJECTED) `echo INJECTED`' }), 'msg: $(echo INJECTED) `echo INJECTED`!')
  assert.equal(sh('printf %s "a\\"{{ x }}"', { x: '$(echo INJECTED)' }), 'a"$(echo INJECTED)')
})

test('renderShellCommand: a hole inside single quotes is refused', () => {
  assert.throws(() => renderShellCommand("echo '{{ x }}'", { x: 'a' }), /\{\{ x \}\} is inside '…' quotes: remove them, values are passed safely as they are/)
  assert.doesNotThrow(() => renderShellCommand("echo 'a' {{ x }} \\'{{ x }}", { x: 'a' }))
})

test('renderShellCommand: two holes, quotes and newlines in a value', () => {
  assert.equal(sh('printf %s-%s {{ a }} "{{ b }}"', { a: 'x;echo INJECTED', b: `it's "q"\nline2` }), `x;echo INJECTED-it's "q"\nline2`)
  assert.deepEqual(renderShellCommand('{{ a }} {{ a }}', { a: 1 }).env, { TREK_WF_1: '1', TREK_WF_2: '1' })
  assert.throws(() => renderShellCommand('x {{ y }}', { y: null }), /\{\{ y \}\} is empty in this run/)
  assert.equal(sh('printf %s {{ l }}', { l: ['a', 'b'] }), 'a, b')
})

test('checkShellTemplate: the template problems plus single-quoted holes', () => {
  const found = checkShellTemplate("echo '{{ ticket.id }}' {{ nope }}", scope)
  assert.deepEqual(found.map((p) => [p.message, p.at]), [["{{ ticket.id }} is inside '…' quotes: remove them, values are passed safely as they are", 6], ['unknown property nope', 23]])
  assert.deepEqual(checkShellTemplate('echo "{{ ticket.id }}" {{ worktree.branch }}', scope), [])
})

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A temp dir with two files, so an unquoted `*` would glob into FILE_A FILE_B. The commands run
// under the POSIX shells, or under `shells` (bash for the bash-only syntax).
const withDir = (fn, shells = POSIX_SHELLS) => {
  const dir = mkdtempSync(join(tmpdir(), 'trek-wf-sh-'))
  try {
    writeFileSync(join(dir, 'FILE_A'), '')
    writeFileSync(join(dir, 'FILE_B'), '')
    return fn((text, values) => runUnder(shells, text, values, dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const V = { x: 'a   b *' }

test('renderShellCommand: holes in contexts it cannot place are refused', () => {
  const sub = /is inside \$\( \) or backticks: move it out, e\.g\. into a variable first/
  for (const t of ['echo "$(printf "<%s>" "{{ x }}")"', 'echo "$(printf "<%s>" {{ x }})"', 'echo `printf %s {{ x }}`', 'echo $(echo ( {{ x }} ))']) {
    assert.throws(() => renderShellCommand(t, V), sub, t)
    assert.match(checkShellTemplate(t, T.object({ x: T.string }))[0].message, sub, t)
  }
  const heredoc = /is in or after a heredoc: pass it another way/
  assert.throws(() => renderShellCommand('cat <<EOF\n{{ x }}\nEOF', V), heredoc)
  assert.throws(() => renderShellCommand("cat <<'EOF'\n{{ x }}\nEOF", V), heredoc)
  assert.throws(() => renderShellCommand('cat <<-EOF\nx\nEOF\necho {{ x }}', V), heredoc)
  const evaluated = /can't be used here: the shell would evaluate it/
  for (const t of ['[[ {{ x }} -eq 1 ]]', 'echo $(( {{ x }} + 1 ))', '(( {{ x }} > 1 ))', 'let n={{ x }}', 'eval {{ x }}', 'true; export A={{ x }}', 'source {{ x }}', '. {{ x }}']) {
    assert.throws(() => renderShellCommand(t, V), evaluated, t)
  }
  assert.doesNotThrow(() => renderShellCommand('echo evaluate {{ x }}', V))
  assert.throws(() => renderShellCommand("printf %s $'a' $'it\\'s {{ x }}'", V), /is inside '…' quotes/)
})

test('renderShellCommand: comments and the literal brace escape', () => {
  withDir((sh) => {
    assert.equal(sh('# say "hi"\nprintf "<%s>" {{ x }}', V), '<a   b *>')
    assert.equal(sh("# don't\nprintf \"<%s>\" {{ x }}", V), '<a   b *>')
    assert.equal(sh('printf "<%s>" 1 # {{ nothing }} here\n', V), '<1>')
    assert.equal(sh('printf %s \\{{x}}', V), '{{x}}')
    assert.equal(sh('echo $(echo hi) {{ x }}', V), 'hi a   b *\n')
    assert.equal(sh('echo "$(echo hi)" "{{ x }}"', V), 'hi a   b *\n')
    assert.equal(sh('printf "<%s>" {{ x }} | cat', V), '<a   b *>')
  })
  assert.equal(renderShellCommand("awk '\\{{print}}'", {}).command, "awk '{{print}}'")
  assert.deepEqual(checkShellTemplate("awk '\\{{print}}' {{ ticket.id }}", scope), [])
})

// bash-only syntax (dash, Debian's /bin/sh, has none of it): run under bash.
test('renderShellCommand: $\'…\' and herestrings, under bash', { skip: NO_BASH }, () => {
  withDir((sh) => {
    assert.equal(sh("printf %s $'it\\'s' {{ x }}", V), "it'sa   b *")
    assert.equal(sh('cat <<< {{ x }}', V), 'a   b *\n')
  }, [BASH])
})

test('renderShellCommand: evaluating contexts are refused wherever the command sits', () => {
  const evaluated = /can't be used here: the shell would evaluate it/
  const probe = 'a[$(echo PWNED >&2)]'
  for (const t of [
    'if [[ {{ x }} -eq 1 ]]; then echo y; fi', '! [[ {{ x }} -eq 1 ]]', '{ [[ {{ x }} -eq 1 ]]; }', 'while [[ {{ x }} -eq 1 ]]; do :; done',
    'if (( {{ x }} > 1 )); then :; fi', 'echo $(( {{ x }} ))',
    'A=1 eval {{ x }}', 'command eval {{ x }}', 'if true; then eval {{ x }}; fi', 'echo {{ x }} let',
    'a[{{ x }}]=1', 'b=1 a[{{ x }}]=1'
  ]) assert.throws(() => renderShellCommand(t, { x: probe }), evaluated, t)
  const param = /can't be used inside \$\{ \}: the shell may evaluate it/
  for (const t of ['echo ${a[{{ x }}]}', 'echo ${unset:-{{ x }}}', 'echo "${unset:-{{ x }}}"']) assert.throws(() => renderShellCommand(t, { x: probe }), param, t)
  assert.match(checkShellTemplate('if [[ {{ ticket.id }} -eq 1 ]]; then :; fi', scope)[0].message, evaluated)
})

test('renderShellCommand: shifts in arithmetic are no heredoc; a single-bracket test renders and does not evaluate', () => {
  withDir((sh) => {
    assert.equal(sh('echo $((1<<2)); printf "<%s>" {{ x }}', V), '4\n<a   b *>')
    assert.equal(sh('[ {{ x }} = "a   b *" ] && printf yes', V), 'yes')
    assert.equal(sh('[ {{ x }} = 1 ] || printf no', { x: 'a[$(echo PWNED >&2)]' }), 'no')
    assert.equal(sh('echo "${HOME:+h}" {{ x }}', V), 'h a   b *\n')
  })
})

test('renderShellCommand: $[ ] arithmetic; . and source only as commands; trap', () => {
  const evaluated = /can't be used here: the shell would evaluate it/
  for (const t of ['echo "$[ {{ x }} + 1 ]"', 'echo $[ {{ x }} ]', '. {{ x }}', 'source {{ x }}', 'if true; then . {{ x }}; fi', 'A=1 source {{ x }}', 'command . {{ x }}', 'time source {{ x }}', 'trap {{ x }} EXIT', 'echo {{ x }}; trap :', 'echo hi && trap {{ x }} EXIT']) {
    if (t === 'echo {{ x }}; trap :') { assert.doesNotThrow(() => renderShellCommand(t, V), t); continue }
    assert.throws(() => renderShellCommand(t, V), evaluated, t)
  }
  assert.doesNotThrow(() => renderShellCommand('find . -name {{ x }}', V))
  assert.doesNotThrow(() => renderShellCommand('grep -rn {{ x }} .', V))
  withDir((sh) => {
    assert.equal(sh('find . -name {{ x }}', { x: 'FILE_A' }).trim(), './FILE_A')
    assert.equal(sh('find . -name {{ x }}', { x: '*' }).split('\n').filter(Boolean).sort().join(), '.,./FILE_A,./FILE_B')
  })
})

test('renderShellCommand: $[ ] arithmetic outside the holes, under bash', { skip: NO_BASH }, () => {
  withDir((sh) => assert.equal(sh('echo "a$[1+1]" {{ x }}', { x: 'v' }), 'a2 v\n'), [BASH])
})

test('renderShellCommand: builtins that evaluate their arguments as variable names', () => {
  const evaluated = /can't be used here: the shell would evaluate it/
  const probe = { x: 'a[$(echo PWNED >&2)]' }
  for (const t of [
    'read {{ x }}', 'read -r {{ x }} < f', 'unset {{ x }}', 'alias {{ x }}', 'mapfile {{ x }}', 'readarray -t {{ x }}', 'getopts ab {{ x }}',
    'A=1 read {{ x }}', 'command unset {{ x }}', 'builtin read {{ x }}', 'if true; then unset {{ x }}; fi', 'echo hi && read {{ x }}',
    'printf -v {{ x }} %s 1', 'printf -v out %s {{ x }}', 'printf %s {{ x }} -v', 'printf -v{{ x }} %s 1', 'printf {{ x }}', 'printf "{{ x }}" 1',
    'test -v {{ x }}', '[ -v {{ x }} ]', 'if [ -v {{ x }} ]; then :; fi', 'command test -v {{ x }}'
  ]) assert.throws(() => renderShellCommand(t, probe), evaluated, t)
  for (const t of [
    'printf %s {{ x }}', 'printf "<%s>" {{ x }}', 'printf -- {{ x }}', '[ {{ x }} = 1 ]', 'test {{ x }} = 1', 'test -n {{ x }}',
    'echo read {{ x }}', 'echo {{ x }}; read y', 'grep -v {{ x }} f', 'echo -v {{ x }}', 'read y; echo {{ x }}', 'printf "Hi {{ x }}"'
  ]) assert.doesNotThrow(() => renderShellCommand(t, probe), t)
  assert.match(checkShellTemplate('read {{ ticket.id }}', scope)[0].message, evaluated)
  assert.match(checkShellTemplate('printf -v out %s {{ ticket.id }}', scope)[0].message, evaluated)
  assert.deepEqual(checkShellTemplate('printf %s {{ ticket.id }}', scope), [])
  withDir((sh) => {
    assert.equal(sh('printf %s {{ x }}', probe), 'a[$(echo PWNED >&2)]')
    assert.equal(sh('[ {{ x }} = 1 ] || printf no', probe), 'no')
  })
})

test('renderShellCommand: test / [ with holes in two adjacent arguments (a value could be the operator)', () => {
  const evaluated = /can't be used here: the shell would evaluate it/
  const V2 = { a: '-v', b: 'a[$(echo PWNED >&2)]', x: 'p', y: 'q' }
  for (const t of ['[ {{ a }} {{ b }} ]', 'test -{{ a }} x{{ b }}', '[ {{ a }} {{ b }} -a x ]', 'if [ "{{ a }}" "{{ b }}" ]; then :; fi']) {
    assert.throws(() => renderShellCommand(t, V2), evaluated, t)
  }
  for (const t of ['[ -n {{ x }} ]', '[ {{ x }} = {{ y }} ]', '[ {{ x }} = 1 ]', 'echo {{ a }} {{ b }}', '[ {{ x }} ]; echo {{ y }}']) {
    assert.doesNotThrow(() => renderShellCommand(t, V2), t)
  }
  assert.match(checkShellTemplate('[ {{ ticket.id }} {{ ticket.id }} ]', scope)[0].message, evaluated)
})
