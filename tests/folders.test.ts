// folder and writable lines: where a worker works, and which other folders a Codex worker may write.
import type { FsEntry, SessionInfo } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { placesOf } from '../hooks/folders'
import { helpOf, promptOf } from '../hooks/prompt'
import {
  AGENT,
  agentStore,
  arrange,
  ENTRY,
  ENV,
  fixturePath,
  isMarked,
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
  expect(promptOf('codex-where: /x\ngo', codex).error).toContain(
    'known keys are model, tools, thinking, brief, folder, writable and allow-mcp',
  )
})

test('the help says how long folder and writable lines hold, and that pi has no writable folders', () => {
  const help = helpOf(codex, [])
  expect(help).toContain('folder holds for all of them; brief, writable and allow-mcp hold for their own message only')
  expect(help).toContain('Repeat on each follow-up or interrupt: that needs it')
  expect(help).toContain('fleet denies sandbox escalations without a dialog')
  expect(help).toContain('fleet approves each matching call once without checking arguments')
  expect(help).toContain('While extra folders are writable')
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
  expect(result.answer).toContain(`it holds a git repository at ${LOCKS}/vendor/.git`)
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

const piLines = `${[
  { type: 'session', version: 3, id: 'pi-a1', cwd: WORKTREE },
  { type: 'message_start', message: { role: 'assistant', provider: 'google', model: 'gemini-2.5-flash' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi finished' } },
  { type: 'message_end', message: { role: 'assistant', usage: { input: 3, output: 4, cacheRead: 1, cacheWrite: 2 } } },
]
  .map((e) => JSON.stringify(e))
  .join('\n')}\n`

test("pi works in its agent's folder, and its writable lines change nothing, which its answer says", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(piLines))
  store.seed('a1', { harness: 'pi' })
  places(on)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\nwritable: ${EVIDENCE}\nlook` })
  const { chunks, result } = await run($)
  expect(result.answer).toContain('pi finished')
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

for (const explicit of [true, false])
  test(`pi locks its ${explicit ? 'explicit' : 'implicit'} folder across a write and a read without a session event`, async ($, on) => {
    const spawns: Spawn[] = []
    const store = arrange(on, spawns, split(piLines))
    store.seed('a1', { harness: 'pi' })
    places(on)
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: `${explicit ? `folder: ${WORKTREE}\n` : ''}tools: write\nedit` })
    expect((await run($)).result.answer).toContain('pi finished')
    expect(store.record('a1')?.folderLocked).toBe(true)
    expect(store.record('a1')?.session).toBeUndefined()
    await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'review' })
    expect((await run($, { ...STEP, turnId: 't2' })).result.answer).toContain('pi finished')
    expect(spawns.map((s) => isMarked(s.input))).toEqual([true, false])
    expect(spawns[1]?.cwd).toBe(explicit ? WORKTREE : undefined)
    await $.turn.start({ turnId: 't3', agentId: 'a1', text: `folder: ${LOCKS}\nedit` })
    expect((await run($, { ...STEP, turnId: 't3' })).result.answer).toContain("an agent's folder is set by its first message")
    expect(spawns).toHaveLength(2)
  })

for (const harness of ['pi', 'codex'])
  test(`${harness} after reload honours the saved implicit folder even without a session id`, async ($, on) => {
    const spawns: Spawn[] = []
    const store = arrange(on, spawns, split(harness === 'pi' ? piLines : lines))
    store.seed('a1', { harness, folderLocked: true })
    places(on)
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
    expect((await run($)).result.answer).toContain("an agent's folder is set by its first message")
    expect(spawns).toHaveLength(0)
  })

test('a saved folder accepts the same Windows path, then refuses a changed real path on resume', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { choice: { folder: 'C:\\project\\wt' }, session: 's1' })
  on('session.info', () => ({ value: { platform: 'windows' } as unknown as SessionInfo }))
  let realPath = 'C:\\project\\wt'
  onStat(on, (path) => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: path === '/tmp' ? path : realPath } }))
  on('fs.list', () => ({ value: [] }))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'folder: C:/project/wt\ngo' })
  expect((await run($)).result.answer).toContain('all done')
  realPath = 'C:\\project\\other'
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'again' })
  expect((await run($, { ...STEP, turnId: 't2' })).result.answer).toContain("an agent's folder is set by its first message")
  expect(spawns).toHaveLength(1)
})

test('the scoped worker note follows permissions, leaving slash commands and empty prompts alone', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  places(on)
  for (const [i, text] of ['go', `writable: ${EVIDENCE}\nreport`, '/compact', 'tools: write', 'continue', 'again'].entries()) {
    const turnId = `t${i}`
    await $.turn.start({ turnId, agentId: 'a1', text })
    await run($, { ...STEP, turnId })
  }
  expect(spawns[1]?.input).toContain('Sandbox escalation requests are denied')
  expect(spawns[1]?.input).toContain("Codex did not load this project's .codex")
  expect(spawns[2]?.env).toMatchObject({ FLEET_WORKSPACE: 'reset', RELAY_POLICY: 'ask', RELAY_ADD_DIRS: '[]' })
  expect(spawns[2]?.input).toBe('/compact')
  expect(spawns[3]?.input).toBe('')
  expect(spawns[3]?.env?.FLEET_WORKSPACE).toBe('reset')
  expect(spawns[4]?.input).toContain('commit your own work')
  expect(spawns[5]?.input).toBe('again')
  expect(spawns[5]?.env?.FLEET_WORKSPACE).toBe('')
  expect(spawns[5]?.env?.CODEX_CONFIG).toBeUndefined()
})

for (const key of ['folder', 'writable'])
  for (const [problem, reason] of [
    ['missing real path', 'fleet could not resolve its real path.'],
    ['unreadable', 'fleet could not finish checking /work/repo-wt.'],
    ['deep git', 'it holds a git repository at /work/repo-wt/a/a/a/a/a/.GiT'],
    ['link', 'fleet cannot check the link or special entry at /work/repo-wt/a.'],
    ['replaced', 'could not confirm the same folder'],
  ] as const)
    test(`${key} refuses a directory if ${problem}`, async ($, on) => {
      const spawns: Spawn[] = []
      arrange(on, spawns, split(lines))
      let checks = 0
      onStat(on, (path) => {
        if (path !== WORKTREE) throw new Error('ENOENT')
        const realPath = problem === 'replaced' && checks++ ? LOCKS : WORKTREE
        return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, ...(problem === 'missing real path' ? {} : { realPath }) } }
      })
      on('fs.list', (_, e) => {
        if (!fixturePath(e.path).startsWith(WORKTREE)) return { value: [] }
        if (problem === 'unreadable') throw new Error('EACCES')
        const git = fixturePath(e.path).endsWith('/a/a/a/a/a')
        return {
          value:
            problem === 'deep git' || problem === 'link'
              ? [
                  {
                    name: git ? '.GiT' : 'a',
                    kind: git ? ('file' as const) : ('dir' as const),
                    isLink: problem === 'link',
                    size: 0,
                    mtimeMs: 0,
                  },
                ]
              : [],
        }
      })
      await $.turn.start({ turnId: 't1', agentId: 'a1', text: `${key}: ${WORKTREE}\ngo` })
      const { result } = await run($)
      expect(result.answer).toContain(reason)
      expect(spawns).toHaveLength(0)
    })

// Exercise the scan bounds without thousands of round trips through the test engine.
test('only a complete scan can pass at the depth, count and time limits', async () => {
  let timeout = () => {}
  let count = 0
  const dir = (name: string) => ({ name, kind: 'dir', isLink: false })
  const check = (list: (path: string) => Promise<unknown[]>) =>
    placesOf(
      {
        env: { get: async () => undefined },
        session: { info: async () => ({ platform: 'linux' }) },
        fs: {
          stat: async (realPath: string) => ({ kind: 'dir', realPath }),
          list: (path: string) => (path.startsWith(WORKTREE) ? list(path) : Promise.resolve([])),
        },
        clock: {
          after: (_ms: number, fire: () => void) => {
            timeout = fire
            return { cancel: () => {} }
          },
        },
      } as unknown as Parameters<typeof placesOf>[0],
      codex,
      { folder: WORKTREE },
      undefined,
      false,
      false,
    )
  for (const size of [2000, 2001]) {
    const result = await check(async (path) => (path === WORKTREE ? Array.from({ length: size }, (_, i) => dir(String(i))) : []))
    expect('error' in result).toBe(size > 2000)
  }
  for (const depth of [32, 33]) {
    count = 0
    const result = await check(async () => (count++ < depth ? [dir('a')] : []))
    expect('error' in result).toBe(depth > 32)
  }
  const result = await check(async () => {
    timeout()
    return new Promise(() => {})
  })
  expect('error' in result && result.error).toContain('timed out')
})

for (const harness of ['codex', 'pi']) {
  for (const [why, text, answer] of [
    ['a missing folder', 'folder: /work/gone\ngo', 'no folder is there'],
    ['a temporary folder', 'folder: /tmp/wt\ngo', 'system temporary folder'],
    [
      'a model error',
      harness === 'codex' ? 'model: provider/\ngo' : 'model: two words\ngo',
      harness === 'codex' ? 'names no model id' : 'expected one whitespace-free value',
    ],
    ['fleet-help', 'fleet-help', `${harness} prompt lines`],
  ] as const)
    test(`${harness} accepts a corrected first folder after ${why} and then locks it`, async ($, on) => {
      const spawns: Spawn[] = []
      const store = arrange(on, spawns, split(harness === 'pi' ? piLines : lines))
      store.seed('a1', { harness })
      places(on, { [WORKTREE]: WORKTREE, [LOCKS]: LOCKS, '/tmp/wt': '/tmp/wt' })
      await $.turn.start({ turnId: 't1', agentId: 'a1', text })
      const first = (await run($)).result.answer
      expect(first).toContain(answer)
      expect(store.record('a1')?.report).toBe(first)
      expect(store.record('a1')?.folderLocked).toBe(false)
      expect(spawns).toHaveLength(0)
      await $.turn.start({ turnId: 't2', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
      const retry = await run($, { ...STEP, turnId: 't2', messageCount: 2 })
      expect(retry.result.answer).toContain(harness === 'pi' ? 'pi finished' : 'all done')
      expect(spawns[0]?.cwd).toBe(WORKTREE)
      expect(store.record('a1')?.folderLocked).toBe(true)
      await $.turn.start({ turnId: 't3', agentId: 'a1', text: `folder: ${LOCKS}\ngo` })
      expect((await run($, { ...STEP, turnId: 't3', messageCount: 3 })).result.answer).toContain(`works in ${WORKTREE}`)
      expect(spawns).toHaveLength(1)
    })

  test(`${harness} can set its first folder after reloading a refused turn`, async ($, on) => {
    const spawns: Spawn[] = []
    const store = arrange(on, spawns, split(harness === 'pi' ? piLines : lines))
    store.seed('a1', { harness, folderLocked: false, report: 'no folder is there' })
    places(on)
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
    await run($)
    expect(spawns[0]?.cwd).toBe(WORKTREE)
  })

  for (const report of ['', 'last answer'])
    test(`a pre-upgrade ${harness} turn locks its implicit folder with report ${JSON.stringify(report)} and no session`, async ($, on) => {
      const spawns: Spawn[] = []
      const store = arrange(on, spawns, split(harness === 'pi' ? piLines : lines))
      store.seed('a1', { harness, report })
      places(on)
      await $.turn.start({ turnId: 't1', agentId: 'a1', text: `folder: ${WORKTREE}\ngo` })
      expect((await run($)).result.answer).toContain("an agent's folder is set by its first message")
      expect(spawns).toEqual([])
    })
}

const metadata = [
  { name: 'HEAD', kind: 'file' },
  { name: 'objects', kind: 'dir' },
  { name: 'refs', kind: 'dir' },
] as const

for (const key of ['folder', 'writable']) {
  test(`${key} explains which unreadable ancestor prevented the Git check and how to proceed`, async ($, on) => {
    const spawns: Spawn[] = []
    arrange(on, spawns, split(lines))
    onStat(on, (path) => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: path } }))
    on('fs.list', (_, e) => {
      if (fixturePath(e.path) === '/work') throw new Error('EACCES')
      return { value: [] }
    })
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: `${key}: ${WORKTREE}\ngo` })
    const { result } = await run($)
    expect(result.answer).toContain('could not list /work to check for Git metadata')
    expect(result.answer).toContain('choose a folder with readable ancestors')
    expect(spawns).toEqual([])
  })

  for (const [path, real, why] of [
    ['C:/wt/GIT~1/logs', 'C:/wt/GIT~1/logs', 'short names'],
    ['C:/wt/.git::$INDEX_ALLOCATION', 'C:/wt/.git', 'alternate data streams'],
    ['/work/link', '/work/GIT~2', 'short names'],
    ['/work/store', '/work/store', 'found a git directory at /work/store'],
    ['/work/ref', '/work/store/objects/pack', 'inside a git directory at /work/store'],
    ['/work/store/wt', '/work/store/wt', 'Choose a worktree outside the bare repository or Git directory.'],
    ['/work', '/work', 'found a git directory at /work/store'],
    ['/tmp', '/tmp', 'system temporary folder'],
    ['/work/link', '/private/tmp/checkout', 'system temporary folder'],
  ] as const)
    test(`${key} rejects ${path} resolving to ${real} because of ${why}`, async ($, on) => {
      const spawns: Spawn[] = []
      arrange(on, spawns, split(lines))
      places(on, { [path]: real }, [], {
        '/work': [{ name: 'store', kind: 'dir' }],
        '/work/store': [...metadata],
      })
      await $.turn.start({ turnId: 't1', agentId: 'a1', text: `${key}: ${path}\ngo` })
      expect((await run($)).result.answer).toContain(why)
      expect(spawns).toEqual([])
    })
}

function tempEngine(platform: string) {
  const env: Record<string, string> = { TEMP: 'C:\\Temp\\', TMP: 'D:/CACHEF~1', TMPDIR: '/alias', SystemRoot: 'C:/Windows' }
  const resolved: Record<string, string> = { '/alias': '/scratch/tmp', 'D:/CACHEF~1': 'D:/CacheFolder' }
  return {
    env: { get: async (key: string) => env[key] },
    session: { info: async () => ({ platform }) },
    fs: {
      stat: async (path: string) => ({ kind: 'dir', realPath: resolved[path] ?? path }),
      list: async () => [],
    },
    clock: { after: () => ({ cancel: () => {} }) },
  } as unknown as Parameters<typeof placesOf>[0]
}

test('temporary roots include Windows TEMP, TMP and a resolved TMPDIR, with directory boundaries', async () => {
  const engine = tempEngine('windows')
  for (const adapter of [codex, pi]) {
    for (const folder of ['c:/TEMP/work', 'D:/cachefolder', '/scratch/tmp/demo', 'C:/WINDOWS/tEmp/work', '/SCRATCH/Tmp/demo']) {
      const result = await placesOf(engine, adapter, { folder }, undefined, false, false)
      expect('error' in result && result.error).toContain('system temporary folder')
    }
    for (const folder of ['C:/template', '/tmp2']) {
      const result = await placesOf(engine, adapter, { folder }, undefined, false, false)
      expect(result).toMatchObject({ folder })
    }
  }
})

for (const adapter of [codex, pi])
  test(`${adapter.name} folds temporary paths on macOS and keeps Linux case sensitive`, async () => {
    for (const folder of ['/private/TMP/x', '/TMP', '/Alias/work', '/Scratch/TMP/work']) {
      const mac = await placesOf(tempEngine('macos'), adapter, { folder }, undefined, false, false)
      expect('error' in mac && mac.error).toContain('system temporary folder')
      const linux = await placesOf(tempEngine('linux'), adapter, { folder }, undefined, false, false)
      expect(linux).toMatchObject({ folder })
    }
    const folder = '/private/tmp-other'
    expect(await placesOf(tempEngine('macos'), adapter, { folder }, undefined, false, false)).toMatchObject({ folder })
  })

test('pi ignores MCP grants, never loads MCP and tells the caller', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(piLines))
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'allow-mcp: fixture*/lookup\nlook' })
  const { result } = await run($)
  expect(spawns[0]?.argv).toContain('--no-mcp')
  expect(spawns[0]?.env?.RELAY_ALLOW_MCP).toBeUndefined()
  expect(result.answer).toContain('pi runs without MCP, so fleet ignored the allow-mcp lines.')
})
