import { expect, mock, type TestBody, test } from 'claude-code/testing'
import {
  agentStore,
  arrange,
  bottom,
  done,
  ENV,
  fixturePath,
  hang,
  hold,
  INBOX_FILE,
  isInbox,
  lines,
  node,
  onStat,
  pinRead,
  ROOT,
  removed,
  run,
  runTurn,
  SID,
  type Spawn,
  say,
  split,
  taskOf,
  type Write,
} from './helpers'

const DELIVERED = 'Delivered to the running codex agent; codex reads it at its next step.'
type TestOn = Parameters<TestBody>[1]

// bottom() without its fs.write and fs.stat hooks: codex-acp installed under any home, each write seen.
function codexWorld(on: TestOn, env: Record<string, string>, written: (write: Write) => void) {
  mock.env(on, env)
  on('agent.list', () => ({
    value: [
      {
        id: 'a1',
        description: 'x',
        type: 'fleet:codex',
        status: 'running',
        kind: 'local_agent',
        taskStatus: 'running',
        label: 'x',
        startTime: 0,
        cwd: '/work',
        tokenCount: 0,
        tokenSamples: [],
        hasRow: true,
      },
    ],
  }))
  on('fs.write', (_, e) => {
    written({ path: fixturePath(e.path), text: e.text })
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e, next) => next(e))
  on('session.messages', () => ({ value: [] }))
  node(on)
  on('fs.stat', (_, e, next) => {
    if (fixturePath(e.path).endsWith('/node_modules/@agentclientprotocol/codex-acp/dist/index.js'))
      return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
    if (fixturePath(e.path).endsWith('/.codex')) throw new Error('ENOENT')
    return next(e)
  })
  pinRead(on)
  agentStore(on, { a1: { harness: 'codex' } })
}

const START = [{ relay: 'session', sessionId: SID }, { relay: 'model', name: 'gpt-6.1-sol' }, { relay: 'steered' }]

test('a SendMessage to a live codex agent is steered into its inbox', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  const delivered = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 't' })
  expect(delivered.result).toEqual({ success: true, message: DELIVERED })
  expect(isInbox('codex', writes.at(-1)?.path ?? '')).toBe(true)
  expect(writes.at(-1)?.text.split('\n')).toContain(JSON.stringify('also do B'))
  await clock.advance(30 * 60 * 1000)
  await pending
})

// Captured 2026-10-28: a message typed into a running fleet agent's view reaches it only as this attachment,
// at its next step, which no model reads.
const TYPED = (text: string) =>
  `<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.\n</system-reminder>`
const QUEUED = (agentId: string, text: string) => ({
  message: {
    type: 'attachment' as const,
    name: 'queued_command',
    role: 'user' as const,
    isMeta: true as const,
    content: [{ type: 'text' as const, text: TYPED(text) }],
  },
  door: 'delivery' as const,
  origin: { kind: 'composer' as const },
  uuid: 'u1',
  agentId,
})

test("a message typed into a running codex agent's view is steered into its inbox, an interrupt too", async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  await $.session.append(QUEUED('a1', 'also do B\non two lines'))
  expect(isInbox('codex', writes.at(-1)?.path ?? '')).toBe(true)
  expect(writes.at(-1)?.text.split('\n')).toContain(JSON.stringify('also do B\non two lines'))
  await $.session.append(QUEUED('a1', 'interrupt: stop and do C'))
  expect(writes.at(-1)?.text.split('\n')).toContain(JSON.stringify({ interrupt: 'stop and do C' }))
  await clock.advance(30 * 60 * 1000)
  await pending
})

test('an attachment for an agent with no live run, or of another kind, writes nothing', async ($, on) => {
  const writes: Write[] = []
  bottom(on, writes)
  await $.session.append(QUEUED('a1', 'later'))
  await $.session.append({ ...QUEUED('a1', 'x'), message: { ...QUEUED('a1', 'x').message, name: 'nested_memory' } })
  expect(writes).toEqual([])
})

test("a queued delivery the person did not type, or whose framing is not a typed message's, never steers", async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  const before = writes.length
  // Found by review: a nested agent's end, a peer's or a channel's message ride the same attachment.
  await $.session.append({ ...QUEUED('a1', 'from a notification'), origin: { kind: 'task-notification' } })
  const raw = { type: 'text' as const, text: '<task-notification>\n<status>completed</status>\n</task-notification>' }
  await $.session.append({ ...QUEUED('a1', 'x'), message: { ...QUEUED('a1', 'x').message, content: [raw] } })
  expect(writes.length).toBe(before)
  await clock.advance(30 * 60 * 1000)
  await pending
})

test('a SendMessage to an agent with no live run becomes a follow-up', async ($, on) => {
  const writes: Write[] = []
  bottom(on, writes)
  let called = false
  on('tool.call', { tool: 'SendMessage' }, (_, e) => {
    called = true
    return { result: { success: true, message: `queued for ${e.to}` } }
  })
  const answered = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'later', tool_use_id: 't' })
  expect(called).toBe(true)
  expect(answered.result).toEqual({ success: true, message: 'queued for a1' })
  expect(writes).toEqual([])
})

test('a SendMessage that asks for an idle notice goes on to the engine', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  let called = false
  on('tool.call', { tool: 'SendMessage' }, () => {
    called = true
    return { result: { success: true, message: 'subscribed' } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  const before = writes.length
  const answered = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', notify_when_idle: true, tool_use_id: 't' })
  expect(called).toBe(true)
  expect(answered.result).toEqual({ success: true, message: 'subscribed' })
  expect(writes.length).toBe(before)
  await clock.advance(30 * 60 * 1000)
  await pending
})

test('the inbox is removed when the codex run ends', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 't' })
  expect(writes.at(-1)?.text).toContain('also do B')
  await clock.advance(30 * 60 * 1000)
  await pending
  // Removed, not emptied: the next run has a file of its own.
  expect(removed(on).filter((path) => isInbox('codex', path))).toHaveLength(1)
})

test('a steer codex consumed is not reported as undelivered', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  const steered = [{ relay: 'steered' }, say('m1', 'all done'), ...done()]
  const runControl = hold(on, spawns, writes, START, steered)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  for (let i = 0; i < 20 && spawns.length === 0; i += 1) await clock.settle()
  expect(spawns).toHaveLength(1)
  const delivered = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 't' })
  expect(delivered.result).toEqual({ success: true, message: DELIVERED })
  expect(writes.at(-1)?.text).toContain('also do B')
  runControl.release()
  const { result } = await pending
  expect(result.answer).toContain('all done')
  expect(result.answer).not.toContain('Not delivered before codex finished')
})

test('a steer codex never took is named as undelivered', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  const finished = [say('m1', 'all done'), ...done()]
  const runControl = hold(on, spawns, writes, START, finished)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  for (let i = 0; i < 20 && spawns.length === 0; i += 1) await clock.settle()
  expect(spawns).toHaveLength(1)
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 't' })
  expect(writes.at(-1)?.text).toContain('also do B')
  runControl.release()
  const { result } = await pending
  expect(result.answer).toContain('Not delivered before codex finished (send again as a follow-up):')
  expect(result.answer).toContain('also do B')
  expect(result.answer.indexOf('Not delivered before codex finished')).toBeLessThan(result.answer.indexOf('— answered by codex'))
})

test('with no home folder there is no inbox, never the shared /tmp, codex does not run, and a SendMessage becomes a follow-up', async ($, on) => {
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes, { TMPDIR: '/tmp' })
  let called = false
  on('tool.call', { tool: 'SendMessage' }, () => {
    called = true
    return { result: { success: true, message: 'queued' } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 't' })
  expect(called).toBe(true)
  expect(writes).toEqual([])
  expect(spawns).toEqual([])
  expect(result.answer).toContain('needs a home folder')
})

test('an inbox that cannot be written means no steering, not a failed run', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines), 0, [], 'reject')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(spawns[0]?.env?.RELAY_INBOX).toBe('')
  expect(result.answer.endsWith('all done\n\n— answered by codex, gpt-6.1-sol')).toBe(true)
})

test('USERPROFILE stands in for HOME', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  // A drive path is relative on Linux and a colon cannot be created on a WSL Windows mount.
  const profile = ROOT.includes('\\') ? 'C:/Users/u' : '/Users/u'
  codexWorld(on, { HOME: '', USERPROFILE: profile }, () => {})
  on('process.spawn', async function* (_, e, next) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield { stream: 'stdout' as const, text: `${START.map((event) => JSON.stringify(event)).join('\n')}\n` }
    await new Promise<void>((resolve) => {
      if (next.signal.aborted) resolve()
      else next.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  expect(spawns[0]?.env?.RELAY_INBOX).toMatch(INBOX_FILE('codex', profile))
  await clock.advance(30 * 60 * 1000)
  await pending
})

test('an interrupt: message that ends the codex run reruns it on the same session after the steers it cut off', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  let interrupted!: () => void
  const asked = new Promise<void>((resolve) => {
    interrupted = resolve
  })
  codexWorld(on, ENV, (write) => {
    writes.push(write)
    if (write.text.includes('"interrupt"')) interrupted()
  })
  const call = {
    sessionId: SID,
    update: { toolCallId: 'exec-1', title: 'sleep 30', kind: 'execute', status: 'in_progress', content: [], sessionUpdate: 'tool_call' },
  }
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    if (spawns.length === 1) {
      yield { stream: 'stdout' as const, text: `${[...START, call].map((event) => JSON.stringify(event)).join('\n')}\n` }
      await asked
      // The relay exits without reporting the interrupt as run, so the core runs it.
      return { value: { code: 1, signal: null } }
    }
    yield { stream: 'stdout' as const, text: lines }
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = runTurn($)
  await clock.settle()
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'also do B', tool_use_id: 's' })
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: stop and do C', tool_use_id: 'i' })
  expect(sent.result).toEqual({
    success: true,
    message: 'Interrupting the running codex agent: it stops its current step, then takes this message.',
  })
  expect(writes.find((w) => w.text.includes('"interrupt"'))?.text.split('\n')).toContain(JSON.stringify({ interrupt: 'stop and do C' }))
  const { chunks, result } = await pending
  expect(spawns).toHaveLength(2)
  expect(spawns[1]?.argv).toEqual(spawns[0]?.argv)
  expect(spawns[1]?.env).toMatchObject({ RELAY_SESSION: SID })
  expect(taskOf(spawns[1]?.input)).toBe('also do B\n\nstop and do C')
  // The interrupted run's command stays in the turn's record of what the worker did.
  expect(result.answer).toBe('all done\n\nWorker activity: ran 1 command (sleep 30).\n\n— answered by codex, gpt-6.1-sol')
  const blocks = chunks.filter((c) => c.kind === 'text' || c.kind === 'thinking').map((c) => (c as { index: number }).index)
  expect(blocks).toEqual([...blocks].sort((a, b) => a - b))
  expect(chunks.some((c) => c.kind === 'text' && c.text.includes('▸ interrupted'))).toBe(true)
})

const NOTICE = { relay: 'notice', message: "fleet could not end this run's processes (taskkill exited 1); check for ones left running." }

test("a notice from the run an interrupt replaced still ends the turn's answer, once", async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  let interrupted!: () => void
  const asked = new Promise<void>((resolve) => {
    interrupted = resolve
  })
  codexWorld(on, ENV, (write) => {
    writes.push(write)
    if (write.text.includes('"interrupt"')) interrupted()
  })
  const call = {
    sessionId: SID,
    update: { toolCallId: 'exec-1', title: 'sleep 30', kind: 'execute', status: 'in_progress', content: [], sessionUpdate: 'tool_call' },
  }
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    if (spawns.length === 1) {
      yield { stream: 'stdout' as const, text: `${[NOTICE, ...START, call].map((event) => JSON.stringify(event)).join('\n')}\n` }
      await asked
      // The relay exits without reporting the interrupt as run, so the core runs it.
      return { value: { code: 1, signal: null } }
    }
    yield { stream: 'stdout' as const, text: `${JSON.stringify(NOTICE)}\n${lines}` }
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = runTurn($)
  await clock.settle()
  const sent = await $.tool.call({
    tool: 'SendMessage',
    to: 'a1',
    message: 'interrupt: model: bogus\ntools: read\nbrief: /missing.md\nstop and do C',
    tool_use_id: 'i',
  })
  expect(sent.result).toEqual({
    success: true,
    message: 'Interrupting the running codex agent: it stops its current step, then takes this message.',
  })
  expect(writes.some((w) => w.text.includes('"interrupt"'))).toBe(true)
  const { result } = await pending
  expect(spawns).toHaveLength(2)
  expect(spawns[1]?.input).toBe('model: bogus\ntools: read\nbrief: /missing.md\nstop and do C')
  expect(spawns[1]?.env?.RELAY_AGENT_MODE).toBe('workspace-write')
  expect(result.answer.split(NOTICE.message)).toHaveLength(2)
})

test('a plain steer is still a steer, and only steers are named as undelivered', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  hang(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interruption is fine, carry on', tool_use_id: 's' })
  expect(sent.result).toEqual({ success: true, message: DELIVERED })
  await clock.advance(30 * 60 * 1000)
  const { result } = await pending
  expect(result.answer).toContain('Not delivered before codex finished')
  expect(result.answer).toContain('interruption is fine, carry on')
})

test('an interrupt that lands after codex finished keeps the answer and names the interrupt as undelivered', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  const { release } = hold(on, spawns, writes, [...START, say('m1', 'all done'), ...done()], [])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: too late', tool_use_id: 'i' })
  release()
  const { result } = await pending
  expect(spawns).toHaveLength(1)
  expect(result.answer).toContain('all done')
  expect(result.answer).toContain('Not delivered before codex finished')
  expect(result.answer).toContain('too late')
})

for (const [replacement, expected, first = 'folder: /work/wt\nwritable: /work/old\ngo'] of [
  ['next', []],
  ['writable: /work/new\nnext', ['/work/new'], 'go'],
  ['next', [], 'writable: /work/old\ngo'],
  ['writable: /work/new\nnext', ['/work/new']],
  ['folder: /work/other\nnext', undefined],
  ['writable: relative\nnext', undefined],
  ['writable: /work/GIT~1\nnext', undefined],
  ['writable: /work/.git\nnext', undefined],
] as const)
  test(`after ${JSON.stringify(first)}, an interrupt checks ${JSON.stringify(replacement)} before resuming even with a partial answer`, async ($, on) => {
    const clock = mock.clock(on)
    const spawns: Spawn[] = []
    const writes: Write[] = []
    bottom(on, writes)
    on('session.messages', () => ({ value: [] }))
    onStat(on, (path) => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: path } }))
    on('fs.list', () => ({ value: [] }))
    let release!: () => void
    const sent = new Promise<void>((resolve) => {
      release = resolve
    })
    on('process.spawn', async function* (_, e) {
      spawns.push({ argv: [...e.argv], input: e.input, env: e.env, cwd: e.cwd })
      if (spawns.length === 1) {
        yield { stream: 'stdout' as const, text: `${[...START, say('m1', 'partial')].map((e) => JSON.stringify(e)).join('\n')}\n` }
        await sent
        if (expected) yield { stream: 'stdout' as const, text: '{"relay":"restart"}\n{"relay":"done","stopReason":"cancelled"}\n' }
        else yield* split(lines)
      } else yield* split(lines)
      return { value: { code: 0, signal: null } }
    })
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: first })
    const pending = runTurn($)
    await clock.settle()
    expect(spawns[0]?.env?.RELAY_ADD_DIRS).toBe(first === 'go' ? '[]' : '["/work/old"]')
    const before = writes.length
    for (const message of [
      ...(first === 'go' ? [] : ['ordinary steer']),
      'folder: /work/wt\nok',
      'tools: write\ncodex-writable: /work/other\nedit',
    ]) {
      const reply = await $.tool.call({ tool: 'SendMessage', to: 'a1', message, tool_use_id: 's' })
      expect(reply.result).toMatchObject({ success: false, message: expect.stringContaining('separate follow-up') })
    }
    expect(writes).toHaveLength(before)
    const reply = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: `interrupt: ${replacement}`, tool_use_id: 'i' })
    if (!expected) expect(writes).toHaveLength(before)
    else if (first === 'go') expect(JSON.parse(writes.at(-1)?.text ?? '{}')).toEqual({ interrupt: replacement, restart: true })
    release()
    const { result } = await pending
    if (!expected) {
      expect(spawns).toHaveLength(1)
      expect(reply.result).toMatchObject({ success: false, message: expect.stringContaining('Invalid codex prompt line') })
      expect(result.answer).toContain('all done')
      return
    }
    expect(spawns).toHaveLength(2)
    const folder = first.startsWith('folder:')
    const scoped = folder || expected.length > 0
    expect(spawns[1]?.cwd).toBe(folder ? '/work/wt' : undefined)
    expect(spawns[1]?.env).toMatchObject({
      RELAY_SESSION: SID,
      RELAY_ADD_DIRS: JSON.stringify(expected),
      RELAY_POLICY: scoped ? 'deny' : 'ask',
      FLEET_WORKSPACE: scoped ? 'untrusted' : 'reset',
    })
    expect(taskOf(spawns[1]?.input)).toBe('next')
    expect(result.answer).toContain('all done')
    expect(result.answer).not.toContain('partial')
  })

test('directory headers cannot steer a running ordinary codex agent, including a typed message', async ($, on) => {
  const clock = mock.clock(on)
  const writes: Write[] = []
  hang(on, [], writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  const before = writes.length
  await $.session.append(QUEUED('a1', 'folder: /work/other\nedit'))
  const reply = await $.tool.call({
    tool: 'SendMessage',
    to: 'a1',
    message: 'tools: write\ncodex-writable: /work/new\ngo',
    tool_use_id: 's',
  })
  expect(reply.result).toMatchObject({ success: false })
  expect(writes).toHaveLength(before)
  await clock.advance(30 * 60 * 1000)
  await pending
})

test('a writable interrupt after an ordinary interrupt reopens with only the new message', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  bottom(on, writes)
  on('session.messages', () => ({ value: [] }))
  onStat(on, (path) => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: path } }))
  on('fs.list', () => ({ value: [] }))
  let first!: () => void
  let second!: () => void
  const ordinary = new Promise<void>((resolve) => {
    first = resolve
  })
  const scoped = new Promise<void>((resolve) => {
    second = resolve
  })
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    if (spawns.length === 1) {
      yield { stream: 'stdout' as const, text: `${START.map((e) => JSON.stringify(e)).join('\n')}\n` }
      await ordinary
      yield { stream: 'stdout' as const, text: '{"relay":"interrupted"}\n{"relay":"steered"}\n' }
      await scoped
      yield { stream: 'stdout' as const, text: '{"relay":"restart"}\n' }
    } else yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = runTurn($)
  await clock.settle()
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: tools: read\nlook', tool_use_id: 'i1' })
  first()
  await clock.settle()
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: writable: /work/new\nedit', tool_use_id: 'i2' })
  second()
  expect((await pending).result.answer).toContain('all done')
  expect(spawns).toHaveLength(2)
  expect(spawns[1]?.env).toMatchObject({ RELAY_SESSION: SID, RELAY_ADD_DIRS: '["/work/new"]', RELAY_POLICY: 'deny' })
  expect(taskOf(spawns[1]?.input)).toBe('edit')
})

for (const [first, replacement, expected] of [
  ['allow-mcp: db/lookup\ngo', 'next', '[]'],
  ['allow-mcp: db/lookup\ngo', 'allow-mcp: test*/read\nnext', '["test*/read"]'],
  ['go', 'allow-mcp: db/lookup\nnext', '["db/lookup"]'],
] as const)
  test(`MCP grants on interrupt from ${JSON.stringify(first)} to ${JSON.stringify(replacement)}`, async ($, on) => {
    const clock = mock.clock(on)
    const spawns: Spawn[] = []
    const writes: Write[] = []
    bottom(on, writes)
    on('session.messages', () => ({ value: [] }))
    let release!: () => void
    const sent = new Promise<void>((resolve) => {
      release = resolve
    })
    on('process.spawn', async function* (_, e) {
      spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
      if (spawns.length === 1) {
        const events = first === 'go' ? START : [...START, { relay: 'approved_mcp', name: 'db/lookup' }]
        yield { stream: 'stdout' as const, text: `${events.map((x) => JSON.stringify(x)).join('\n')}\n` }
        await sent
        yield { stream: 'stdout' as const, text: '{"relay":"restart"}\n' }
      } else yield* split(lines)
      return { value: { code: 0, signal: null } }
    })
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: first })
    const pending = runTurn($)
    await clock.settle()
    const before = writes.length
    for (const message of ['allow-mcp: db/lookup\nsteer', 'interrupt: allow-mcp: db/*\nnext', ...(first === 'go' ? [] : ['plain steer'])]) {
      const reply = await $.tool.call({ tool: 'SendMessage', to: 'a1', message, tool_use_id: 's' })
      expect(reply.result).toMatchObject({ success: false })
    }
    expect(writes).toHaveLength(before)
    const reply = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: `interrupt: ${replacement}`, tool_use_id: 'i' })
    expect(reply.result).toMatchObject({ success: true })
    if (first === 'go') expect(JSON.parse(writes.at(-1)?.text ?? '{}')).toEqual({ interrupt: replacement, restart: true })
    release()
    const { result } = await pending
    expect(spawns[1]?.env).toMatchObject({ RELAY_SESSION: SID, RELAY_ALLOW_MCP: expected, RELAY_POLICY: 'ask' })
    expect(taskOf(spawns[1]?.input)).toBe('next')
    if (first !== 'go') expect(result.answer).toContain('fleet automatically approved these MCP calls:\n- db/lookup')
  })
