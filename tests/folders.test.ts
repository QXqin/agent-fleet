// folder and writable lines: where a worker works, and which other folders a Codex worker may write.
import type { FsEntry, SessionInfo } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { helpOf, promptOf } from '../hooks/prompt'
import {
  AGENT,
  agentStore,
  arrange,
  ENTRY,
  ENV,
  fixturePath,
  lines,
  NODE,
  onStat,
  pinRead,
  run,
  type Spawn,
  STEP,
  split,
  taskOf,
} from './helpers'

type TestOn = Parameters<TestBody>[1]

const WORKTREE = '/work/repo-wt'
const EVIDENCE = '/work/evidence'
const LOCKS = '/work/locks'
// Folders that exist, by path, with where each really is; files; and what each lists.
function places(
  on: TestOn,
  dirs: Record<string, string> = { [WORKTREE]: WORKTREE, [EVIDENCE]: EVIDENCE, [LOCKS]: LOCKS },
  files: string[] = [],
  listed: Record<string, { name: string; kind: 'file' | 'dir' }[]> = {},
) {
  onStat(on, (path) => {
    if (Object.hasOwn(dirs, path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: dirs[path] } }
    if (files.includes(path)) return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false, realPath: path } }
    throw new Error('ENOENT')
  })
  on('fs.list', (_, e) => ({
    value: (listed[fixturePath(e.path)] ?? []).map((entry): FsEntry => ({ ...entry, size: 0, mtimeMs: 0, isLink: false }) as FsEntry),
  }))
}
// The text the step streamed, as Claude reads it when the agent does not hand back.
const streamed = (chunks: { kind: string; text?: string }[]) => chunks.map((c) => (c.kind === 'text' ? (c.text ?? '') : '')).join('')
const addDirs = (spawn: Spawn | undefined) => (spawn?.env?.RELAY_ADD_DIRS === undefined ? undefined : JSON.parse(spawn.env.RELAY_ADD_DIRS))

test('folder and writable lines are absolute paths; writable lines add up, one folder each', () => {
  expect(promptOf(`folder: ${WORKTREE}\nwritable: ${EVIDENCE}\nwritable: ${LOCKS}\ngo`, codex)).toEqual({
    prompt: 'go',
    folder: WORKTREE,
    writable: [EVIDENCE, LOCKS],
  })
  expect(promptOf('codex-folder: C:/work/wt\ngo', codex).folder).toBe('C:/work/wt')
  expect(promptOf('folder: work/wt\ngo', codex).error).toBe(
    'Invalid codex prompt line "folder: work/wt": folder must be an absolute path, starting with / or, on Windows, a drive such as C:/.',
  )
  expect(promptOf('writable: /my evidence\ngo', codex).error).toContain('expected one absolute path with no spaces.')
  expect(promptOf('codex-where: /x\ngo', codex).error).toContain('known keys are model, tools, thinking, brief, folder and writable')
})

test('the help says how long folder and writable lines hold, and that pi has no writable folders', () => {
  const help = helpOf(codex, [])
  expect(help).toContain('folder holds for all of them; brief and writable hold for their own message only')
  expect(help).toContain('its .git kept read-only; one line per folder, for this message only')
  expect(help).toContain('With a folder or writable line fleet refuses every git request, git add and git commit included')
  expect(helpOf(pi, [])).toContain('writable:           ignored: pi has no sandbox')
})

test("a folder line starts codex in that folder and is kept for the agent's follow-ups; writable folders are the message's own", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  places(on)
  await $.turn.start({
    turnId: 't1',
    agentId: 'a1',
    text: `folder: ${WORKTREE}\nwritable: ${EVIDENCE}\nwritable: ${LOCKS}\nwrite the report`,
  })
  await run($)
  expect(spawns[0]?.cwd).toBe(WORKTREE)
  expect(addDirs(spawns[0])).toEqual([EVIDENCE, LOCKS])
  expect(taskOf(spawns[0]?.input)).toBe('write the report')
  expect(store.record('a1')?.choice).toEqual({ folder: WORKTREE })
  // The follow-up: the same folder, no writable folders.
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'now fix it' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns[1]?.cwd).toBe(WORKTREE)
  expect(addDirs(spawns[1])).toEqual([])
})

test('a folder is set once: a follow-up naming another is refused and runs nothing', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  places(on)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
  await run($)
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: `folder: ${EVIDENCE}\ngo on` })
  const { result } = await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns).toHaveLength(1)
  expect(result.answer).toContain(`an agent's folder is set by its first message, and this agent works in ${WORKTREE}. Start a new agent`)
})

for (const [why, path, said] of [
  ['missing', '/work/gone', 'no folder is there. Create it first'],
  ['a file', '/work/notes.txt', 'it is not a folder'],
  ['a .git folder', '/work/repo/.git', 'it is a .git folder or inside one'],
  ['inside .git', '/work/repo/.git/worktrees/wt', 'it is a .git folder or inside one'],
  ['a link into .git', '/work/link', 'it is a .git folder or inside one'],
] as const)
  for (const key of ['folder', 'writable'])
    test(`a ${key} line naming ${why} is refused, and nothing runs`, async ($, on) => {
      const spawns: Spawn[] = []
      arrange(on, spawns, split(lines))
      places(
        on,
        {
          [WORKTREE]: WORKTREE,
          '/work/repo/.git': '/work/repo/.git',
          '/work/repo/.git/worktrees/wt': '/work/repo/.git/worktrees/wt',
          '/work/link': '/work/repo/.git',
        },
        ['/work/notes.txt'],
      )
      await $.turn.start({ turnId: 't1', agentId: 'a1', text: `${key}: ${path}\ngo` })
      const { result } = await run($)
      expect(spawns).toEqual([])
      expect(result.answer).toContain(`Invalid codex prompt line "${key}: ${path}": ${said}`)
    })

test('a writable folder holding another repository below its top is refused; its own top-level .git is the sandbox’s to keep', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  places(on, { [EVIDENCE]: EVIDENCE, [LOCKS]: LOCKS }, [], {
    [EVIDENCE]: [
      { name: '.git', kind: 'dir' },
      { name: 'runs', kind: 'dir' },
    ],
    [`${EVIDENCE}/runs`]: [{ name: 'a.log', kind: 'file' }],
    [LOCKS]: [{ name: 'vendor', kind: 'dir' }],
    [`${LOCKS}/vendor`]: [{ name: '.git', kind: 'file' }],
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `writable: ${EVIDENCE}\ngo` })
  await run($)
  expect(addDirs(spawns[0])).toEqual([EVIDENCE])
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: `writable: ${LOCKS}\ngo` })
  const { result } = await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns).toHaveLength(1)
  expect(result.answer).toContain(`it holds a git repository at ${LOCKS}/vendor/.git, whose .git the sandbox would not keep read-only`)
})

test('a read-only message ignores its writable lines and says so', async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  on('agent.list', () => ({ value: [AGENT] }))
  on('fs.write', () => ({ value: undefined }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e, next) => next(e))
  on('session.messages', () => ({ value: [] }))
  // codex lists no MCP servers; every folder exists, none holds a .codex.
  on('process.run', (_, e, next) =>
    e.argv[0] === 'node' ? { value: NODE } : e.argv[0] === 'codex' ? { value: { ...NODE, stdout: '[]' } } : next(e),
  )
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) === ENTRY) return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
    if (fixturePath(e.path).endsWith('/.codex')) throw new Error('ENOENT')
    return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: fixturePath(e.path) } }
  })
  on('fs.list', () => ({ value: [] }))
  pinRead(on)
  agentStore(on, { a1: { harness: 'codex' } })
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `tools: read\nwritable: ${EVIDENCE}\nlook` })
  const { chunks, result } = await run($)
  expect(spawns).toHaveLength(1)
  expect(addDirs(spawns[0])).toEqual([])
  expect(result.answer).toContain('This message ran read-only, so its writable lines were ignored')
  expect(streamed(chunks as never)).toContain('This message ran read-only, so its writable lines were ignored')
})

test("pi works in its agent's folder, and its writable lines change nothing, which its answer says", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi' })
  places(on)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\nwritable: ${EVIDENCE}\nlook` })
  const { chunks, result } = await run($)
  expect(spawns[0]?.cwd).toBe(WORKTREE)
  expect(spawns[0]?.env?.RELAY_ADD_DIRS).toBeUndefined()
  expect(result.answer).toContain('pi has no sandbox, so the writable lines changed nothing')
  expect(streamed(chunks as never)).toContain('pi has no sandbox, so the writable lines changed nothing')
})

test("a new session in a folder holding only CLAUDE.md is pointed to it, the folder's, not the session's", async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  places(on, { [WORKTREE]: WORKTREE }, [`${WORKTREE}/CLAUDE.md`])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
  await run($)
  expect(spawns[0]?.input).toContain('This project keeps its instructions in CLAUDE.md')
})

test('on Linux a drive folder is refused as not absolute', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  on('session.info', () => ({ value: { platform: 'linux' } as unknown as SessionInfo }))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'folder: C:/work/wt\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('a drive path such as C:/ is absolute only on Windows')
})
