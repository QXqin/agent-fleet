import { expect, test } from 'claude-code/testing'

import { codex } from '../../hooks/adapters/codex'
import { plainGitWrite, touchesGit } from '../../hooks/adapters/git-writes'

// Quoted operators are allowed: inside quotes without $, `, \ or ! the shell passes them as text.
const ALLOWED = [
  'git add sum.py',
  'git add -A',
  'git add .',
  "git add 'path with spaces/a.py'",
  'git add "path with spaces/a.py"',
  'git add -- src/a.ts',
  "git commit -m 'fix: add numbers in total'",
  'git commit -m "msg with ; and && inside quotes"',
  'git commit -am "wip"',
  'git commit --no-verify -m x',
  'git commit -n -m x',
  'git commit --fixup=HEAD',
]
const ASKED = [
  'git add a; rm -rf ~',
  'git add a && git push',
  'git add a || true',
  'git add a | tee log',
  'git commit -m `whoami`',
  'git commit -m "$(whoami)"',
  'git commit -m $(whoami)',
  'git commit -m "$HOME"',
  'git commit -m "a\\"b"',
  'git add a > out',
  'git add < list',
  'git add a\nrm -rf ~',
  'git add *.py',
  'git add ~/x',
  "bash -lc 'git add a'",
  "sh -c 'git commit -m x'",
  'git -c core.hooksPath=/tmp commit -m x',
  'git -C /elsewhere add a',
  'git --git-dir=/x add a',
  'git --work-tree /x add a',
  'git commit --amend',
  'git commit --amend --no-edit',
  'git commit --am',
  "git commit '--amend'",
  'git push',
  'git reset --hard',
  'git checkout main',
  'git config user.name x',
  'git rebase main',
  'git',
  '/usr/bin/git add a',
  'GIT_DIR=/x git add a',
  'git add "unterminated',
  'git add a  # comment',
  '',
]

test('only a plain git add or git commit is allowed without asking', () => {
  for (const command of ALLOWED) expect([command, plainGitWrite(command)]).toEqual([command, true])
  for (const command of ASKED) expect([command, plainGitWrite(command)]).toEqual([command, false])
})

test('codex allows a question without asking only when it names a plain git write', () => {
  const ask = { id: '1', title: 'Run command', kind: 'execute', options: [] }
  expect(codex.allowsUnasked({ ...ask, command: 'git add sum.py' })).toBe(true)
  expect(codex.allowsUnasked({ ...ask, command: 'git push' })).toBe(false)
  expect(codex.allowsUnasked({ ...ask, title: 'git add sum.py' })).toBe(false)
})

test('a request that runs git or names a .git folder, however wrapped, touches git; others do not', () => {
  for (const command of [
    'git add a.txt',
    'git -c safe.directory=* commit -m x',
    '"C:\\pwsh.exe" -Command "git commit -m x"',
    'cd sub && git push',
    '/usr/bin/git reset --hard',
    'C:\\Git\\cmd\\git.exe add .',
    "Set-Content -LiteralPath .git -Value 'x'",
    'echo x > C:/repo/.git/HEAD',
    'rm -rf repo/.git',
  ])
    expect([command, touchesGit({ command, title: command })]).toEqual([command, true])
  expect(touchesGit({ title: 'Write C:/repo/.git/config' })).toBe(true)
  for (const command of ['npm test', 'echo digit', 'cat .gitignore', 'ls legit/', 'cargo build --git-fetch-with-cli', 'mkdir .github'])
    expect([command, touchesGit({ command, title: command })]).toEqual([command, false])
})
