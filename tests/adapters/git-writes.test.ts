import { expect, test } from 'claude-code/testing'

import { codex } from '../../hooks/adapters/codex'
import { plainGitWrite } from '../../hooks/adapters/git-writes'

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
