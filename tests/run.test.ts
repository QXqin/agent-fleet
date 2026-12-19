import type { TurnStepChunk, TurnStepResult } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { answerCall, CHILD_CALL, pump, waitStep } from '../hooks/acp/steps'
import { codex } from '../hooks/adapters/codex'
import { turnStep } from '../hooks/turn'
import type { World } from '../hooks/world'
import {
  agentStore,
  arrange,
  bottom,
  done,
  ENTRY,
  ENV,
  expectCodexSpawn,
  fixturePath,
  hang,
  isMarked,
  lines,
  NODE,
  node,
  PIN_FILE,
  pinRead,
  ROOT,
  run,
  runTurn,
  SID,
  type Spawn,
  STEP,
  say,
  split,
  taskOf,
  testWorld,
} from './helpers'

type On = Parameters<TestBody>[1]

const relayLines = (events: unknown[]) => `${events.map((e) => JSON.stringify(e)).join('\n')}\n`
const OPEN = [{ relay: 'session', sessionId: SID }, { relay: 'model', name: 'gpt-6.1-sol' }, { relay: 'steered' }]
const context = (used: number) => ({ sessionId: SID, update: { used, size: 475000, sessionUpdate: 'usage_update' } })

// codex-acp installed, no project .codex, a current Node, and an MCP listing with no servers, for a read-only run's guard.
function codexReady(on: On) {
  pinRead(on)
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) === ENTRY) return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
    if (fixturePath(e.path).endsWith('/.codex')) throw new Error('ENOENT')
    return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: fixturePath(e.path) } }
  })
  on('process.run', (_, e, next) => {
    if (e.argv[0] === 'node') return { value: NODE }
    if (e.argv[0] === 'codex') return { value: { ...NODE, stdout: '[]' } }
    return next(e)
  })
}

// arrange, for a run that may be read-only.
function arrangeReadOnly(on: On, spawns: Spawn[], pieces: { stream: 'stdout' | 'stderr'; text: string }[]) {
  mock.env(on, ENV)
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
  on('fs.write', () => ({ value: undefined }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e, next) => next(e))
  on('session.messages', () => ({ value: [] }))
  codexReady(on)
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* pieces
    return { value: { code: 0, signal: null } }
  })
  return agentStore(on, { a1: { harness: 'codex' } })
}

test('a codex run past the default 30 minutes is stopped with its partial answer, unsigned', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  hang(on, spawns, undefined, ENV, [...OPEN, say('m1', 'half an answer')])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  await clock.advance(30 * 60 * 1000)
  const { chunks, result } = await pending
  expectCodexSpawn(spawns[0], ROOT)
  expect(taskOf(spawns[0]?.input)).toBe('go')
  expect(result.answer).toContain('half an answer')
  expect(result.answer).toContain('codex ran past 30 minutes and was stopped.')
  expect(result.answer).not.toContain('answered by codex')
  expect(result.usage).toEqual({
    model: 'gpt-6.1-sol',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  })
  expect(chunks.some((chunk) => chunk.kind === 'text' && chunk.text.includes('codex ran past 30 minutes and was stopped.'))).toBe(true)
})

test('a timeoutMinutes setting stops a silent codex at its own limit', { options: { timeoutMinutes: 5 } }, async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  hang(on, spawns, undefined, ENV, [...OPEN, say('m1', 'half an answer')])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  let finished = false
  const pending = run($).then((outcome) => {
    finished = true
    return outcome
  })
  await clock.settle()
  await clock.advance(4 * 60 * 1000)
  expect(finished).toBe(false)
  expect(spawns).toHaveLength(1)
  await clock.advance(60 * 1000)
  const { result } = await pending
  expect(result.answer).toContain('half an answer')
  expect(result.answer).toContain('codex ran past 5 minutes and was stopped.')
  expect(result.answer).not.toContain('answered by codex')
})

test('a codex that finishes before the limit is unaffected', { options: { timeoutMinutes: 1 } }, async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  await clock.advance(60 * 60 * 1000)
  expect(result.answer.endsWith('all done\n\n— answered by codex, gpt-6.1-sol')).toBe(true)
  expect(result.answer).not.toContain('codex ran past')
})

test('a codex agent streams codex, names its model and reports codex usage even when pieces split lines', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(relayLines([...OPEN, context(3), say('m1', 'all '), say('m1', 'done'), ...done()])))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: gpt-6-luna\nlist files' })
  const { chunks, result } = await run($)
  expectCodexSpawn(spawns[0], ROOT)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-luna')
  expect(taskOf(spawns[0]?.input)).toBe('list files')
  expect(result.answer.endsWith('all done\n\n— answered by codex, gpt-6.1-sol')).toBe(true)
  expect(chunks.at(-1)).toEqual({
    kind: 'stop',
    stopReason: 'end_turn',
    usage: { model: 'gpt-6.1-sol', input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  })
})

test('a choice stored before a reload still applies to a follow-up', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrangeReadOnly(on, spawns, split(lines))
  store.seed('a1', { harness: 'codex', choice: { model: 'gpt-6-luna', tools: 'read', thinking: 'high' } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6-luna', RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
  expect(JSON.parse(spawns[0]?.env?.RELAY_CONFIG ?? '{}')).toEqual({ reasoning_effort: 'high' })
  expect(taskOf(spawns[0]?.input)).toBe('go')
})

test('a codex agent whose first turn carries no text runs the spawn prompt', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await $.agent.spawn({
    tool_use_id: 'toolu_codex_spawn',
    subagentType: 'fleet:codex',
    prompt: 'from the spawn',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    background: true,
    fork: false,
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: '' })
  await run($)
  expect(taskOf(spawns[0]?.input)).toBe('from the spawn')
})

test('a spawn teaches the harness before agent.list catches up', async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, { TMPDIR: '/tmp', HOME: '/home/u' })
  on('agent.list', () => ({ value: [] }))
  codexReady(on)
  on('fs.write', () => ({ value: undefined }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e, next) => next(e))
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await $.agent.spawn({
    tool_use_id: 'toolu_codex_spawn',
    subagentType: 'fleet:codex',
    prompt: 'from the spawn',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    background: true,
    fork: false,
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: '' })
  const { result } = await run($)
  expect(taskOf(spawns[0]?.input)).toBe('from the spawn')
  expect(result.answer.endsWith('— answered by codex, gpt-6.1-sol')).toBe(true)
})

test('a codex agent hands its report back through SubagentHandback when the session asks for it', async ($, on) => {
  arrange(on, [], split(lines), 0, [{ role: 'user', text: 'report fleet SubagentHandback', toolUses: [] }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('tool_use')
  expect(result.toolUses[0]?.name).toBe('SubagentHandback')
  // A later step, as after a compaction, repeats the report as text: Claude Code takes the last text as the result.
  const again = await run($)
  expect(again.result.answer).toBe(result.answer)
  expect(again.result.toolUses).toEqual([])
})

async function spawnCodex(
  $: Parameters<typeof run>[0],
  permissionMode: string,
  fork = false,
  agent: { isTeammate?: true; workflow?: { runId: string; agentIndex: number } } = {},
) {
  await $.agent.spawn({
    tool_use_id: 'toolu_codex_spawn',
    subagentType: 'fleet:codex',
    prompt: 'go',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    permissionMode,
    background: true,
    fork,
    ...agent,
  })
}

test('an auto-mode spawned agent hands back on its first step even without a session reminder', async ($, on) => {
  const store = arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'auto')
  expect(store.record('a1')).toMatchObject({ harness: 'codex', handback: true, mode: 'auto' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('tool_use')
  expect(result.toolUses[0]?.name).toBe('SubagentHandback')
})

test('a default-mode spawned agent answers in plain text', async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'default')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('end_turn')
  expect(result.toolUses).toEqual([])
  expect(result.answer.endsWith('— answered by codex, gpt-6.1-sol')).toBe(true)
})

test('a fork in auto mode answers in plain text', async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'auto', true)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('end_turn')
  expect(result.toolUses).toEqual([])
  expect(result.answer.endsWith('— answered by codex, gpt-6.1-sol')).toBe(true)
})

test('a fresh world hands back from the persisted decision alone', async ($, on) => {
  const store = arrange(on, [], split(lines))

  store.seed('a1', { harness: 'codex', handback: true })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('tool_use')
  expect(result.toolUses[0]?.name).toBe('SubagentHandback')
})

test('a step that never saw turn.start answers with the last signed report, not the stub', async ($, on) => {
  arrange(on, [], split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const first = await run($)
  const again = await run($, { ...STEP, turnId: 't2' })
  expect(again.result.answer).toBe(first.result.answer)
  expect(again.result.answer).not.toContain('did not run this task')
})

test('a step with no turn after a handback repeats the report as text, never a second handback', async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'auto')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const first = await run($)
  expect(first.result.toolUses[0]?.name).toBe('SubagentHandback')
  const again = await run($, { ...STEP, turnId: 't2' })
  expect(again.result.toolUses).toEqual([])
  expect(again.result.answer).toBe(first.result.answer)
})

test('a step with no turn hands back a saved report that was never delivered', async ($, on) => {
  const store = arrange(on, [], split(lines))

  store.seed('a1', { harness: 'codex', handback: true, report: 'the report', handedBack: false })
  const first = await run($, { ...STEP, turnId: 't2' })
  expect(first.result.toolUses[0]).toEqual({ name: 'SubagentHandback', input: { message: 'the report' } })
  expect(store.record('a1')?.handedBack).toBe(true)
  const again = await run($, { ...STEP, turnId: 't3' })
  expect(again.result.answer).toBe('the report')
  expect(again.result.toolUses).toEqual([])
})

// Captured 2026-10-28: /background right after a fleet spawn. The new process resumed the agent
// with no turn.start, and fleet answered "check the plugin is loaded" while loaded (third-cut session 858bcc0d).
test('a step with no turn and no saved report says the run was cut off, not that fleet is missing', async ($, on) => {
  arrange(on, [], split(lines))
  const { result } = await run($, { ...STEP, turnId: 't3' })
  expect(result.answer).toContain('codex run was cut off before it answered')
  expect(result.answer).not.toContain('did not run this task')
})

test('a spawn keeps its harness in the store, and parallel spawns keep each other', async ($, on) => {
  const store = agentStore(on)
  on('agent.spawn', (_, e) => ({ model: 'haiku', agentId: e.prompt === 'two' ? 'a2' : 'a1' }))
  const spawn = (prompt: string) =>
    $.agent.spawn({
      tool_use_id: `toolu_${prompt}`,
      subagentType: 'fleet:codex',
      prompt,
      description: 'd',
      provider: { plugin: 'engine', tier: 'core' },
      parentModel: 'haiku',
      background: true,
      fork: false,
    })
  await Promise.all([spawn('one'), spawn('two')])
  expect(store.record('a1')).toMatchObject({ harness: 'codex', handback: false })
  expect(store.record('a2')).toMatchObject({ harness: 'codex', handback: false })
  expect([...(store.held.get('agent-ids') as string[])].sort()).toEqual(['a1', 'a2'])
})

// Seen 2026-10-28 after /background: the new process saw no spawn and resumed the agent as general-purpose.
test("a step from an agent the old process spawned is still fleet's, not passed to Claude", async ($, on) => {
  mock.env(on, ENV)
  node(on)
  on('agent.list', () => ({
    value: [
      {
        id: 'a1',
        description: 'x',
        type: 'general-purpose',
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
  agentStore(on, { a1: { harness: 'codex', handback: true } })
  on('session.messages', () => ({ value: [] }))
  let passed = false
  // biome-ignore lint/correctness/useYield: a streaming hook must be an async generator, even one that answers at once
  on('turn.step', async function* (_, e) {
    passed = true
    return { turnId: e.turnId, index: e.index, answer: 'from Claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  const { result } = await run($)
  expect(passed).toBe(false)
  // An auto-mode spawn's handback holds in the new process too, or Claude Code asks for it three times.
  expect(result.toolUses[0]?.name).toBe('SubagentHandback')
  expect(JSON.stringify(result.toolUses[0]?.input)).toContain('codex run was cut off before it answered')
  // The step after the handback's tool result has no turn either.
  const after = await run($, { ...STEP, index: 1 })
  expect(after.result.toolUses).toEqual([])
  expect(after.result.answer).toContain('codex run was cut off before it answered')
})

async function drain(stream: AsyncGenerator<TurnStepChunk, TurnStepResult>): Promise<{ chunks: TurnStepChunk[]; result: TurnStepResult }> {
  const chunks: TurnStepChunk[] = []
  for (;;) {
    const next = await stream.next()
    if (next.done) return { chunks, result: next.value }
    chunks.push(next.value)
  }
}

function fakeWorld(): World {
  const world = testWorld({
    adapters: new Map([['codex', codex]]),
    records: new Map([['a1', { harness: 'codex', handback: false, mode: 'default' }]]),
  })
  return world
}

test('an aborted follow-up leaves no report for a step with no turn to repeat', async () => {
  const world = fakeWorld()
  const state = new Map<string, unknown>()
  const stop = new AbortController()
  let started!: () => void
  const spawned = new Promise<void>((resolve) => {
    started = resolve
  })
  let runs = 0
  const $ = {
    env: { get: async (name: string) => (name === 'HOME' ? ENV.HOME : undefined) },
    fs: {
      write: async () => undefined,
      read: async () => PIN_FILE,
      stat: async (path: string) => {
        if (path === ENTRY) return { kind: 'file', size: 1, mtimeMs: 0, isLink: false }
        throw new Error('ENOENT')
      },
    },
    clock: { after: () => ({ cancel: () => {} }) },
    fleetSteps: {
      wait: ({ agentId, turnId }: { agentId: string; turnId: string }) => waitStep(world, agentId, turnId, () => ({ cancel: () => {} })),
    },
    process: {
      run: async () => NODE,
      spawn: () => {
        runs += 1
        const child = (async function* () {
          if (runs === 1) {
            yield { stream: 'stdout' as const, text: lines }
            return
          }
          started()
          await new Promise<void>((resolve) => {
            if (stop.signal.aborted) resolve()
            else stop.signal.addEventListener('abort', () => resolve(), { once: true })
          })
        })()
        return Object.assign(child, { result: Promise.resolve({ code: 0, signal: null }) })
      },
    },
    plugin: { root: '/' },
    session: { messages: async () => [] },
    store: { get: async () => undefined, set: async () => {} },
    state: {
      get: async (ref: { key: string; id: string }) => ({ value: state.get(`${ref.key}:${ref.id}`), version: 1 }),
      set: async (ref: { key: string; id: string }, value: unknown) => {
        state.set(`${ref.key}:${ref.id}`, value)
        return { value: true, version: 1 }
      },
    },
  } as unknown as Parameters<typeof turnStep>[1]
  const next = { signal: stop.signal } as Parameters<typeof turnStep>[3]
  const e = { ...STEP, agentId: 'a1' }

  world.turns.set('t1', { prompt: 'go' })
  const first = await drain(turnStep(world, $, { ...e, turnId: 't1' }, next))
  expect(first.result.answer).toContain('all done')
  expect(world.records.get('a1')?.report).toBe(first.result.answer)

  world.turns.set('t2', { prompt: 'go' })
  const pending = drain(turnStep(world, $, { ...e, turnId: 't2' }, next))
  await spawned
  stop.abort()
  const second = await pending
  expect(second.result.answer).toBe('')
  expect(world.records.get('a1')?.report).toBe('')

  const third = await drain(turnStep(world, $, { ...e, turnId: 't3' }, next))
  expect(third.result.answer).toContain('was cut off before it answered')
  expect(third.result.answer).not.toContain('all done')
})

test("a second turn's run clears the first turn's report before spawning", async ($, on) => {
  const order: string[] = []
  const store = bottom(on)
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* () {
    order.push(`spawn with report=${store.record('a1')?.report ?? 'none'}`)
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(store.record('a1')?.report).toContain('all done')
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'go' })
  await run($, { ...STEP, turnId: 't2' })
  expect(order).toEqual(['spawn with report=', 'spawn with report='])
})

test('an auto-mode teammate answers in plain text', async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'auto', false, { isTeammate: true })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('end_turn')
  expect(result.toolUses).toEqual([])
})

test('an auto-mode workflow agent answers in plain text', async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await spawnCodex($, 'auto', false, { workflow: { runId: 'wf_1', agentIndex: 0 } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.stopReason).toBe('end_turn')
  expect(result.toolUses).toEqual([])
})

test('a codex that is missing answers in text, never as a Claude model', async ($, on) => {
  bottom(on)
  on('session.messages', () => ({ value: [] }))
  // biome-ignore lint/correctness/useYield: a streaming hook must be an async generator, even one that answers at once
  on('process.spawn', async function* () {
    throw new Error('spawn node ENOENT')
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain('codex could not run')
})

test('a model call codex reports as failed is named in the answer', async ($, on) => {
  const failed = [...OPEN, { relay: 'error', message: '402: more credits needed' }, { relay: 'done', stopReason: 'end_turn' }]
  arrange(on, [], [{ stream: 'stdout', text: relayLines(failed) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain("codex's model call failed: 402: more credits needed")
})

test('a retry that recovers does not read as a failed model call', async ($, on) => {
  const recovered = [...OPEN, { relay: 'error', message: '429 retry' }, say('m1', 'recovered'), ...done()]
  arrange(on, [], [{ stream: 'stdout', text: relayLines(recovered) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain('recovered')
  expect(result.answer).not.toContain('model call failed')
})

test('a codex that exits non-zero reports its stderr', async ($, on) => {
  arrange(on, [], [{ stream: 'stderr', text: '\u001b[31mno key\u001b[0m' }], 1)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain('codex exited with 1.\nno key')
})

test('only the last assistant message is the answer', async ($, on) => {
  const two = [
    ...OPEN,
    say('m1', 'first'),
    context(1),
    say('m2', 'second'),
    context(2),
    ...done({ inputTokens: 2, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 }),
  ]
  arrange(on, [], [{ stream: 'stdout', text: relayLines(two) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toBe('second\n\n— answered by codex, gpt-6.1-sol')
  expect(result.answer).not.toContain('first')
  expect(result.usage).toEqual({
    model: 'gpt-6.1-sol',
    input_tokens: 2,
    output_tokens: 2,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  })
})

test('two usage events report only the last model call', async ($, on) => {
  const two = [
    ...OPEN,
    say('m1', 'first'),
    context(10),
    say('m2', 'second'),
    context(1),
    ...done({ inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 4 }),
  ]
  arrange(on, [], [{ stream: 'stdout', text: relayLines(two) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  // Codex reports its context size, which does not add up: its answer has no tokens line.
  expect(result.answer).not.toContain('Worker tokens')
  expect(result.usage).toEqual({
    model: 'gpt-6.1-sol',
    input_tokens: 1,
    output_tokens: 2,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  })
})

test("a choice line is kept in the agent's record", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))

  store.seed('a1', { harness: 'codex' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: gpt-6-luna\ngo' })
  await run($)
  expect(store.record('a1')?.choice).toEqual({ model: 'gpt-6-luna' })
})

test('a model line never signs for codex: a stream that names no model says so', async ($, on) => {
  const spawns: Spawn[] = []
  const unnamed = [{ relay: 'session', sessionId: SID }, { relay: 'steered' }, say('m1', 'all done'), ...done()]
  arrange(on, spawns, [{ stream: 'stdout', text: relayLines(unnamed) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: gpt-6-luna\ngo' })
  const { result } = await run($)
  expect(result.answer).toBe('all done\n\n— answered by codex, model not reported')
  expect(result.answer).not.toContain('gpt-6-luna')
  expect(result.usage).toBeNull()
})

test('an agent that is not a fleet agent is looked up once, not on every step', async ($, on) => {
  let lists = 0
  on('agent.list', () => {
    lists += 1
    return {
      value: [
        {
          id: 'x1',
          description: 'x',
          type: 'Explore',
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
    }
  })
  // biome-ignore lint/correctness/useYield: a streaming hook must be an async generator, even one that answers at once
  on('turn.step', async function* () {
    return { turnId: 't1', index: 0, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await run($, { ...STEP, agentId: 'x1' })
  await run($, { ...STEP, agentId: 'x1' })
  expect(lists).toBe(1)
})

test('plan mode runs codex read-only', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrangeReadOnly(on, spawns, split(lines))
  store.seed('a1', { harness: 'codex', mode: 'plan' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'look around' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
})

test('plan mode overrides a tools line that could write, so codex still runs read-only', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrangeReadOnly(on, spawns, split(lines))
  store.seed('a1', { harness: 'codex', mode: 'plan' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\nlook around' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
  expect(taskOf(spawns[0]?.input)).toBe('look around')
})

test('an Esc that finds the run parked between steps ends the run, so its harness stops, not only the wait', async () => {
  let cleaned = false
  const gen = (async function* () {
    try {
      yield { kind: 'call-start' as const, id: 'c1', input: { kind: 'execute', title: 'sleep 60' }, usage: null }
      yield { kind: 'call-start' as const, id: 'c2', input: { kind: 'execute', title: 'never' }, usage: null }
    } finally {
      // Where run stops the harness.
      cleaned = true
    }
    return { stopReason: 'end_turn' } as never
  })()
  // Parked at its first yield, as after the step that issued the call.
  await gen.next()
  const job = { turnId: 't1', gen, held: [], outputs: new Map(), abort: new AbortController(), count: 0 }
  const w = {
    tool: 'mcp__plugin_fleet_step__step',
    jobs: new Map([['a1', job]]),
    calls: new Map([['toolu_1', { agentId: 'a1', id: 'c1' }]]),
    spawns: new Map(),
  }
  const esc = new AbortController()
  esc.abort()
  expect(await answerCall(w, 'toolu_1', esc.signal)).toEqual({ result: 'The harness run ended before this call finished.' })
  await Promise.resolve()
  expect(cleaned).toBe(true)
  // A step that still reads the ended run ends the turn, never spins on it.
  const next = pump(w, job, { turnId: 't1', index: 1, agentId: 'a1' }, new AbortController().signal, () => new Promise(() => {}))
  let r = await next.next()
  while (!r.done) r = await next.next()
  expect(r.value.stopReason).toBe('end_turn')
})

test("a nested agent's end that wakes its fleet parent after the parent's run runs nothing and repeats the report", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))

  store.seed('a1', { harness: 'codex', report: 'the report' })
  const text = `<task-notification>\n<task-id>n1</task-id>\n<tool-use-id>${CHILD_CALL}t1_1</tool-use-id>\n<status>completed</status>\n</task-notification>`
  await $.turn.start({ turnId: 't2', agentId: 'a1', text })
  const { result } = await run($, { ...STEP, turnId: 't2' })
  expect(spawns).toHaveLength(0)
  expect(result.answer).toBe('the report')
})

test('a child-call id fleet never issued is an ordinary fleet spawn, whose step runs its harness', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  on('agent.spawn', () => ({ model: 'gpt-6-luna', agentId: 'n1' }))
  await $.agent.spawn({
    tool_use_id: `${CHILD_CALL}t1_1`,
    subagentType: 'fleet:codex',
    prompt: 'List acp',
    description: 'List acp',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'codex',
    parentAgentId: 'a1',
    background: true,
    fork: false,
  })
  await $.turn.start({ turnId: 't1', agentId: 'n1', text: 'List acp' })
  await run($, { ...STEP, agentId: 'n1' })
  expect(spawns).toHaveLength(1)
})

// fleet's own Agent call for a harness subagent: auto mode's classifier gives no verdict on a call no model
// request made (seen live 2026-10-28), so fleet settles the mode's ask, and only that.
test("fleet settles only the mode's ask on its own Agent call: a deny or a rule's ask still stands", async ($, on) => {
  arrange(on, [], split(lines))
  on('agent.spawn', () => ({ model: 'gpt-6.1-sol', agentId: 'a1' }))
  let verdict: { decision: 'allow' | 'ask' | 'deny'; rule?: string } = { decision: 'ask' }
  on('tool.check', () => verdict)
  await spawnCodex($, 'auto')
  const check = (tool_use_id: string, agentId = 'a1') => $.tool.check({ tool: 'Agent', input: {}, tool_use_id, agentId })
  expect((await check(`${CHILD_CALL}t1_1`)).decision).toBe('allow')
  // Not fleet's own call, or not in a fleet agent's loop: the engine's verdict.
  expect((await check('toolu_model_1')).decision).toBe('ask')
  expect((await check(`${CHILD_CALL}t1_1`, 'x1')).decision).toBe('ask')
  verdict = { decision: 'deny' }
  expect((await check(`${CHILD_CALL}t1_1`)).decision).toBe('deny')
  verdict = { decision: 'ask', rule: 'Agent(*)' }
  expect((await check(`${CHILD_CALL}t1_1`)).decision).toBe('ask')
})

// Seen 2026-11-10 on codex: its last message, then a call its sandbox refused, then the end. Claude Code
// takes the last step's text as the answer, and that step held only the signature.
test("an answer said before the run's last call is said again in the last step", async ($, on) => {
  const spawns: Spawn[] = []
  const call = { toolCallId: 'c1', title: 'rex whoami', kind: 'execute' }
  const events = [
    ...OPEN,
    say('m1', 'I need access to rex.'),
    { sessionId: SID, update: { ...call, status: 'in_progress', content: [], sessionUpdate: 'tool_call' } },
    {
      sessionId: SID,
      update: {
        ...call,
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'denied' } }],
        sessionUpdate: 'tool_call_update',
      },
    },
    ...done(),
  ]
  arrange(on, spawns, [{ stream: 'stdout', text: relayLines(events) }])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { chunks, result } = await runTurn($)
  expect(result.answer).toBe('I need access to rex.\n\nWorker activity: ran 1 command (rex whoami).\n\n— answered by codex, gpt-6.1-sol')
  const lastCall = chunks.findLastIndex((c) => c.kind === 'tool')
  const after = chunks.slice(lastCall + 1).map((c) => (c.kind === 'text' ? c.text : ''))
  expect(after.join('')).toBe('I need access to rex.\n\nWorker activity: ran 1 command (rex whoami).\n\n— answered by codex, gpt-6.1-sol')
})

// Found only through agent.list (spawned before fleet loaded, evicted, or a store that did not answer): its
// spawn's mode is unknown, so it runs read-only, never with more than the person gave; nothing is stored
// over the real record.
test('an agent fleet has no record of runs read-only, and its made-up record is never stored', async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  codexReady(on)
  const store = agentStore(on)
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
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'look around' })
  const { result } = await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
  expect(result.answer).toContain('all done')
  expect(result.answer).toContain('fleet has no record of the permission mode this agent was spawned with, so it runs read-only.')
  expect(store.record('a1')).toBeUndefined()
})

test("a background spawn's first step that runs before the spawn hook returns takes the spawn's mode, not read-only", async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  codexReady(on)
  const store = agentStore(on)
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
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  // Claude Code starts the agent's loop before the spawn resolves: its first step is already under way.
  let first: Promise<{ result: TurnStepResult }> | undefined
  on('agent.spawn', async () => {
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'look around' })
    first = run($)
    return { model: 'haiku', agentId: 'a1' }
  })
  await spawnCodex($, 'auto')
  const { result } = await (first as Promise<{ result: TurnStepResult }>)
  expect(spawns[0]?.env?.RELAY_AGENT_MODE).not.toBe('read-only')
  expect(result.answer).not.toContain('fleet has no record')
  expect(store.record('a1')).toMatchObject({ harness: 'codex', mode: 'auto' })
})

test("a resumed agent's first step that runs before the spawn hook returns takes this spawn's mode, not the one it last ran with", async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  codexReady(on)
  // It last ran in the default mode, where codex's questions reach the person.
  const store = agentStore(on, { a1: { harness: 'codex', mode: 'default', session: SID } })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  let first: Promise<{ result: TurnStepResult }> | undefined
  on('agent.spawn', async () => {
    await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'now write it' })
    first = run($, { ...STEP, turnId: 't2', messageCount: 3 })
    return { model: 'haiku', agentId: 'a1' }
  })
  await $.agent.spawn({
    tool_use_id: 'toolu_resume',
    subagentType: 'fleet:codex',
    prompt: 'now write it',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    permissionMode: 'bypassPermissions',
    background: true,
    fork: false,
    resume: { agentId: 'a1' },
  })
  await (first as Promise<{ result: TurnStepResult }>)
  // Bypass: the relay denies every request itself; the default mode's ask would reach a dialog.
  expect(spawns[0]?.env).toMatchObject({ RELAY_POLICY: 'deny', RELAY_SESSION: SID })
  expect(store.record('a1')).toMatchObject({ mode: 'bypassPermissions', session: SID })
})

test('a resumed agent moved to plan mode runs its first step read-only, even when it starts before the spawn returns', async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  codexReady(on)
  agentStore(on, { a1: { harness: 'codex', mode: 'bypassPermissions', session: SID } })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  let first: Promise<{ result: TurnStepResult }> | undefined
  on('agent.spawn', async () => {
    await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'look again' })
    first = run($, { ...STEP, turnId: 't2', messageCount: 3 })
    return { model: 'haiku', agentId: 'a1' }
  })
  await $.agent.spawn({
    tool_use_id: 'toolu_resume',
    subagentType: 'fleet:codex',
    prompt: 'look again',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    permissionMode: 'plan',
    background: true,
    fork: false,
    resume: { agentId: 'a1' },
  })
  await (first as Promise<{ result: TurnStepResult }>)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
})

// A resume whose spawn is denied, or fails, never ran: the agent keeps the mode it had, for both harnesses.
for (const harness of ['codex', 'pi'] as const)
  for (const outcome of ['denied', 'thrown'] as const)
    test(`a ${harness} resume in the default mode that is ${outcome} leaves a plan-mode agent in plan mode, in memory and stored`, async ($, on) => {
      const spawns: Spawn[] = []
      mock.env(on, ENV)
      codexReady(on)
      const store = agentStore(on, { a1: { harness, mode: 'plan', session: SID } })
      on('turn.start', (_, e) => ({ turnId: e.turnId }))
      on('session.messages', () => ({ value: [] }))
      on('fs.write', () => ({ value: undefined }))
      on('process.spawn', async function* (_, e) {
        spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
        yield* split(lines)
        return { value: { code: 0, signal: null } }
      })
      on('agent.spawn', async () => {
        if (outcome === 'thrown') throw new Error('the engine could not start it')
        return { deny: 'busy' }
      })
      const resume = $.agent.spawn({
        tool_use_id: 'toolu_resume',
        subagentType: `fleet:${harness}`,
        prompt: 'now write it',
        description: 'd',
        provider: { plugin: 'engine', tier: 'core' },
        parentModel: 'haiku',
        permissionMode: 'default',
        background: true,
        fork: false,
        resume: { agentId: 'a1' },
      })
      await resume.catch(() => undefined)
      expect(store.record('a1')?.mode).toBe('plan')
      await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'tools: write\ngo' })
      await run($, { ...STEP, turnId: 't2', messageCount: 3 })
      if (harness === 'codex') expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only', RELAY_POLICY: 'deny' })
      else expect(isMarked(spawns[0]?.input)).toBe(false)
    })

test('of two overlapping resumes, the one accepted sets the mode, and the one denied after it leaves it', async ($, on) => {
  mock.env(on, ENV)
  codexReady(on)
  const store = agentStore(on, { a1: { harness: 'codex', mode: 'bypassPermissions', session: SID } })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  let releasePlan!: () => void
  const planHeld = new Promise<void>((resolve) => {
    releasePlan = resolve
  })
  on('agent.spawn', async (_, e) => {
    if (e.permissionMode === 'plan') {
      await planHeld
      return { model: 'haiku', agentId: 'a1' }
    }
    return { deny: 'busy' }
  })
  const spawn = (permissionMode: string) =>
    $.agent.spawn({
      tool_use_id: `toolu_${permissionMode}`,
      subagentType: 'fleet:codex',
      prompt: 'go',
      description: 'd',
      provider: { plugin: 'engine', tier: 'core' },
      parentModel: 'haiku',
      permissionMode,
      background: true,
      fork: false,
      resume: { agentId: 'a1' },
    })
  const plan = spawn('plan')
  await spawn('default')
  // Neither has been accepted yet: the record keeps its mode.
  expect(store.record('a1')?.mode).toBe('bypassPermissions')
  releasePlan()
  await plan
  expect(store.record('a1')?.mode).toBe('plan')
})

test("a turn that started before its resume's spawn returned leaves no seed: a later empty turn runs nothing again", async ($, on) => {
  const spawns: Spawn[] = []
  mock.env(on, ENV)
  codexReady(on)
  agentStore(on, { a1: { harness: 'codex', mode: 'default', session: SID } })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  on('agent.spawn', async () => {
    await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'tools: write\nedit it' })
    await run($, { ...STEP, turnId: 't2', messageCount: 3 })
    return { model: 'haiku', agentId: 'a1' }
  })
  await $.agent.spawn({
    tool_use_id: 'toolu_resume',
    subagentType: 'fleet:codex',
    prompt: 'tools: write\nedit it',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    permissionMode: 'default',
    background: true,
    fork: false,
    resume: { agentId: 'a1' },
  })
  expect(spawns).toHaveLength(1)
  await $.turn.start({ turnId: 't3', agentId: 'a1', text: '' })
  await run($, { ...STEP, turnId: 't3', messageCount: 5 })
  expect(spawns).toHaveLength(1)
})

test('a refusal for an agent fleet has no record of says why it runs read-only, not to leave plan mode', async ($, on) => {
  mock.env(on, ENV)
  node(on)
  agentStore(on)
  // A project .codex folder makes codex refuse a read-only run.
  on('fs.stat', () => ({ value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: '/work/.codex' } }))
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
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.messages', () => ({ value: [] }))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain('fleet has no record of the permission mode this agent was spawned with')
  expect(result.answer).not.toContain('plan mode')
})

test('an edit announces its diff path and the number of other files in its step input', async ($, on) => {
  arrange(
    on,
    [],
    split(
      relayLines([
        ...OPEN,
        {
          sessionId: SID,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit',
            kind: 'edit',
            title: 'Editing files',
            status: 'in_progress',
            content: ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ type: 'diff', path, oldText: '', newText: 'hello' })),
          },
        },
        { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' } },
        say('m1', 'all done'),
        ...done(),
      ]),
    ),
  )
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.toolUses[0]?.input).toEqual({ kind: 'edit', title: 'Editing a.ts and 2 more', path: 'a.ts' })
})
