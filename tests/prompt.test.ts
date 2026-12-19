import type { SessionInfo } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { BRIEF_BYTES, descriptionOf, GUIDE_SKILL, helpOf, isAbsolutePath, nearestModels, promptOf } from '../hooks/prompt'
import { unwrapped } from '../hooks/register'
import {
  agentStore,
  arrange,
  ENTRY,
  ENV,
  expectCodexSpawn,
  fixturePath,
  isMarked,
  lines,
  NODE,
  onRead,
  onStat,
  pinRead,
  ROOT,
  run,
  SID,
  type Spawn,
  STEP,
  STUB,
  split,
  taskOf,
} from './helpers'

type TestOn = Parameters<TestBody>[1]

const HELP = helpOf(codex, [])

// arrange() for a read-only run: codex lists no MCP servers, and every folder it checks exists.
function arrangeReadOnly(on: TestOn, spawns: Spawn[]) {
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
  const store = agentStore(on, { a1: { harness: 'codex' } })
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield* split(lines)
    return { value: { code: 0, signal: null } }
  })
  return store
}

test('codex-model and codex-tools lines are both passed and stripped from the prompt', async ($, on) => {
  const spawns: Spawn[] = []
  arrangeReadOnly(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-tools: read\ncodex-model: gpt-6-luna\nlist files' })
  await run($)
  expectCodexSpawn(spawns[0], ROOT)
  expect(spawns[0]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6-luna', RELAY_AGENT_MODE: 'read-only' })
  expect(taskOf(spawns[0]?.input)).toBe('list files')
})

test('a first message with no tools line runs codex writable and stores no tools choice', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns).toHaveLength(1)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write' })
  expect(store.record('a1')?.choice?.tools).toBeUndefined()
})

test('a first message to a pi agent with no tools line runs read-only, and stores no tools choice', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns).toHaveLength(1)
  expect(isMarked(spawns[0]?.input)).toBe(false)
  expect(store.record('a1')?.choice?.tools).toBeUndefined()
})

test("a pi message gets pi's default tools only with its own tools: write; the next message without one is read-only", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  await run($)
  expect(isMarked(spawns[0]?.input)).toBe(true)
  expect(store.record('a1')?.choice?.tools).toBeUndefined()
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and the docs' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns).toHaveLength(2)
  expect(isMarked(spawns[1]?.input)).toBe(false)
  await $.turn.start({ turnId: 't3', agentId: 'a1', text: 'tools: write\nnow fix it' })
  await run($, { ...STEP, turnId: 't3', messageCount: 3 })
  expect(isMarked(spawns[2]?.input)).toBe(true)
})

test('a pi tools: write in plan mode is neither run nor kept: the agent resumed outside plan mode is read-only', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi', mode: 'plan' })
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  await run($)
  expect(isMarked(spawns[0]?.input)).toBe(false)
  expect(store.record('a1')?.choice?.tools).toBeUndefined()
  // Resumed in the default mode: the resume's spawn sets the agent's mode.
  await $.agent.spawn({
    tool_use_id: 'toolu_resume',
    subagentType: 'fleet:pi',
    prompt: 'go on',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    permissionMode: 'default',
    background: true,
    fork: false,
    resume: { agentId: 'a1' },
  })
  expect(store.record('a1')?.mode).toBe('default')
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'go on' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(isMarked(spawns[1]?.input)).toBe(false)
})

test('a pi tools choice an earlier release stored is ignored: the message runs read-only', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi', choice: { tools: 'write' } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(isMarked(spawns[0]?.input)).toBe(false)
  expect(store.record('a1')?.choice?.tools).toBeUndefined()
})

test('a pi follow-up whose agent has no tools choice stays read-only', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi', session: 'pi-a1' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go on' })
  await run($)
  expect(isMarked(spawns[0]?.input)).toBe(false)
})

test('a tools line on the first message is stored, and its follow-up needs none', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write' })
  expect(store.record('a1')?.choice).toEqual({ tools: 'write' })
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and the docs' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns).toHaveLength(2)
  expect(taskOf(spawns[1]?.input)).toBe('and the docs')
})

test('a saved session with no stored tools choice runs writable', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { session: SID })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go on' })
  await run($)
  expect(spawns).toHaveLength(1)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write' })
})

test("plan mode's forced read-only is not stored, so the agent resumed outside plan mode runs writable", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrangeReadOnly(on, spawns)
  on('agent.spawn', () => ({ model: 'codex', agentId: 'p1' }))
  const spawn = (permissionMode: string, resume?: true) =>
    $.agent.spawn({
      tool_use_id: resume ? 'toolu_resume' : 'toolu_first',
      subagentType: 'fleet:codex',
      prompt: resume ? 'now fix it' : 'look around',
      description: 'd',
      provider: { plugin: 'engine', tier: 'core' },
      parentModel: 'haiku',
      background: true,
      fork: false,
      permissionMode,
      ...(resume ? { resume: { agentId: 'p1' } } : {}),
    } as never)
  await spawn('plan')
  await $.turn.start({ turnId: 't1', agentId: 'p1', text: 'look around' })
  await run($, { ...STEP, agentId: 'p1' })
  expect(spawns).toHaveLength(1)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only' })
  expect(store.record('p1')?.choice?.tools).toBeUndefined()
  expect(store.record('p1')?.session).toBe(SID)
  await spawn('default', true)
  expect(store.record('p1')?.mode).toBe('default')
  await $.turn.start({ turnId: 't2', agentId: 'p1', text: 'now fix it' })
  await run($, { ...STEP, agentId: 'p1', turnId: 't2', messageCount: 2 })
  expect(spawns).toHaveLength(2)
  expect(spawns[1]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write' })
})

test('a follow-up turn without a tools line keeps the agent tools', async ($, on) => {
  const spawns: Spawn[] = []
  arrangeReadOnly(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-tools: read\ngo' })
  await run($)
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and now the tests' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns[1]?.env).toMatchObject({ RELAY_AGENT_MODE: 'read-only' })
  expect(taskOf(spawns[1]?.input)).toBe('and now the tests')
})

test('a codex-thinking line is passed and stripped from the prompt', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-thinking: high\ngo' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_CONFIG: JSON.stringify({ reasoning_effort: 'high' }) })
  expect(taskOf(spawns[0]?.input)).toBe('go')
})

test('an invalid codex-thinking level answers with the bad value and the valid levels without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-thinking: extreme\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('got "extreme"')
  expect(result.answer).toContain('minimal, low, medium, high, xhigh, max, ultra, persistent')
})

test('a follow-up turn without a codex-thinking line keeps the agent thinking level', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-thinking: high\ngo' })
  await run($)
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and now the tests' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns[1]?.env).toMatchObject({ RELAY_CONFIG: JSON.stringify({ reasoning_effort: 'high' }) })
  expect(taskOf(spawns[1]?.input)).toBe('and now the tests')
})

test('a codex-tools line in the body after the task is left in the prompt and sets no tools', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'review this log\ncodex-tools: *' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write' })
  expect(taskOf(spawns[0]?.input)).toBe('review this log\ncodex-tools: *')
})

test('an unknown codex line in the header answers without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-tool: read\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('codex-tool: read')
  expect(result.answer).toContain('model:')
  expect(result.answer).toContain('tools:')
  expect(result.answer).toContain('thinking:')
})

test('a codex-thinking value outside the levels answers without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-thinking: x-high\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('codex-thinking: x-high')
})

test('a codex-tools value of more than one word answers without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-tools: read write\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('"codex-tools: read write"')
})

test('a codex-help line alone answers with HELP without spawning codex or storing anything', async ($, on) => {
  const spawns: Spawn[] = []
  const writes: unknown[] = []
  arrange(on, spawns, split(lines))
  on('state.set', (_, e, next) => {
    writes.push(e.value)
    return next(e)
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-help' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(writes).toEqual([])
  expect(result.answer).toBe(HELP)
})

test('a codex-help line with a task still answers HELP, case-insensitively, without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'CODEX-Help\nlist files' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toBe(HELP)
})

test('an invalid codex header line answers with its reason and then HELP', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-tool: read\ngo' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer.startsWith('Invalid codex prompt line "codex-tool: read": unknown key')).toBe(true)
  expect(result.answer).toContain(HELP)
})

test('a header of model, tools and thinking lines is all passed and stripped', async ($, on) => {
  const spawns: Spawn[] = []
  arrangeReadOnly(on, spawns)
  await $.turn.start({
    turnId: 't1',
    agentId: 'a1',
    text: 'codex-model: gpt-6-luna\ncodex-tools: read\ncodex-thinking: high\nlist files',
  })
  await run($)
  expect(spawns[0]?.env).toMatchObject({
    RELAY_MODEL: 'gpt-6-luna',
    RELAY_AGENT_MODE: 'read-only',
    RELAY_CONFIG: JSON.stringify({ reasoning_effort: 'high' }),
  })
  expect(taskOf(spawns[0]?.input)).toBe('list files')
})

test('a header-only prompt sends an empty message', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'codex-model: gpt-6-luna' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6-luna' })
  expect(taskOf(spawns[0]?.input)).toBe('')
})

test('neutral model, tools and thinking lines are passed and stripped', async ($, on) => {
  const spawns: Spawn[] = []
  arrangeReadOnly(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: gpt-6-luna\ntools: read\nthinking: high\nlist files' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({
    RELAY_MODEL: 'gpt-6-luna',
    RELAY_AGENT_MODE: 'read-only',
    RELAY_CONFIG: JSON.stringify({ reasoning_effort: 'high' }),
  })
  expect(taskOf(spawns[0]?.input)).toBe('list files')
})

test('codex- prompt lines remain aliases beside the neutral ones', async ($, on) => {
  const spawns: Spawn[] = []
  arrangeReadOnly(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: gpt-6-luna\ncodex-tools: read\ncodex-thinking: high\ngo' })
  await run($)
  expect(spawns[0]?.env).toMatchObject({
    RELAY_MODEL: 'gpt-6-luna',
    RELAY_AGENT_MODE: 'read-only',
    RELAY_CONFIG: JSON.stringify({ reasoning_effort: 'high' }),
  })
  expect(taskOf(spawns[0]?.input)).toBe('go')
})

test('a fleet-help line answers with HELP without spawning codex', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'fleet-help' })
  const { result } = await run($)
  expect(spawns).toEqual([])
  expect(result.answer).toBe(HELP)
})

test('prose that merely starts with a key word is not a header', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'models are hard\nthinking about it\ngo' })
  await run($)
  expectCodexSpawn(spawns[0], ROOT)
  expect(taskOf(spawns[0]?.input)).toBe('models are hard\nthinking about it\ngo')
})

test("a tools line outside the adapter's list is refused; thinking levels come from the adapter", () => {
  const refused = promptOf('tools: edit\ngo', STUB)
  expect(refused.error).toContain('read, write')
  expect(refused.prompt).toBe('tools: edit\ngo')
  expect(promptOf('tools: read\ngo', STUB).tools).toBe('read')
  expect(promptOf('thinking: low\ngo', STUB).thinking).toBe('low')
  expect(promptOf('thinking: extreme\ngo', STUB).error).toContain('low, high')
})

test('help is generated from the adapter fields', () => {
  const stubHelp = helpOf(STUB, [])
  expect(stubHelp).toContain(
    'tools: read|write   no line: everything the harness allows; read: read-only. It carries over:\n  tools: read     stub reads only.',
  )
  expect(helpOf({ ...STUB, toolsPerMessage: 'read' }, [])).toContain(
    'tools: read|write   no line: read-only, as tools: read. A tools line holds for its own message only, never a later one:',
  )
  expect(stubHelp).toContain('low, high')
  expect(stubHelp).toContain('— answered by stub')
  expect(stubHelp).toContain("Model precedence: a model line, then stub's own default.")
  expect(HELP).toContain('minimal, low, medium, high, xhigh, max, ultra, persistent')
  expect(HELP).toContain('at its next step')
  expect(HELP).toContain('interrupt:')
})

test('help and description say codex steers mid-run and takes interrupt:', () => {
  expect(HELP).toContain(codex.tools.read)
  expect(descriptionOf(codex, [])).toContain('steers it mid-run')
  expect(descriptionOf(codex, [])).toContain('`interrupt:`')
  expect(descriptionOf(codex, ['gpt-6-luna'])).toContain(
    '`model: gpt-6-luna` `tools: read|write` `thinking: high`; no tools line runs it writable.',
  )
})

test('the help says how long each line holds, for pi and for codex, with no line contradicting another', () => {
  expect(helpOf(pi, [])).toContain(
    "model and thinking hold for this agent's later messages until a new line replaces them; folder holds for all of them; brief, writable and allow-mcp hold for their own message only; tools holds for its own message only, a running steer or interrupt included, from the moment the message reaches the worker: one without tools: write stops every tool call that has not started.",
  )
  expect(helpOf(codex, [])).toContain("tools holds for this agent's later messages too.")
  expect(helpOf(pi, [])).not.toContain('Each holds for')
})

test("pi's help and description say a message with no tools line is read-only, and write holds for its message", () => {
  expect(helpOf(pi, [])).toContain('no line: read-only, as tools: read. A tools line holds for its own message only, never a later one:')
  expect(helpOf(pi, [])).not.toContain('It carries over')
  expect(descriptionOf(pi, [])).toContain(
    'no tools line runs it read-only; `tools: write` lets it edit and run commands for that message only.',
  )
  expect(descriptionOf(pi, [])).not.toContain('runs it writable')
})

test('each description says to start a fleet agent only when the person asks for fleet, and never recommends one', () => {
  for (const adapter of [codex, pi]) {
    const description = descriptionOf(adapter, [])
    expect(description).toContain('Start one only when the person asks for fleet, fleet:codex or fleet:pi by name')
    // No reason for Claude to choose fleet on its own.
    expect(description).not.toContain('different model family')
    expect(description).not.toContain('in parallel')
    expect(description).not.toContain('without spending your own model')
    expect(description).toContain(`load the \`${GUIDE_SKILL}\` skill`)
  }
  // Not `delegate`: a person's own skill of that name keeps it.
  expect(GUIDE_SKILL).toBe('fleet:guide')
})

test('a model line starting with - is refused, so it can never be read as a flag', () => {
  expect(promptOf('model: --dangerously-skip-permissions\ngo', codex).error).toBeDefined()
  expect(promptOf('model: provider/x-y\ngo', codex).error).toBeUndefined()
})

test("a teammate's wrapped message reaches the harness unwrapped, its prompt lines read from the top", async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  const text = '<teammate-message teammate_id="team-lead" summary="x">\nmodel: gpt-6-luna\nlist files\n</teammate-message>'
  await $.turn.start({ turnId: 't1', agentId: 'a1', text })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6-luna' })
  expect(taskOf(spawns[0]?.input)).toBe('list files')
})

test('two wrapped teammate messages become one prompt; text around an envelope is left as written', () => {
  const two =
    '<teammate-message teammate_id="a">\nfirst\n</teammate-message>\n<teammate-message teammate_id="b">\nsecond\n</teammate-message>'
  expect(unwrapped(two)).toBe('first\n\nsecond')
  const mixed = 'see <teammate-message teammate_id="a">x</teammate-message> here'
  expect(unwrapped(mixed)).toBe(mixed)
})

test("an envelope's quoted > and CRLF lines stay out of the task, and unclosed openers cost linear time", () => {
  expect(unwrapped('<teammate-message summary="a > b">\nmodel: x\ngo\n</teammate-message>')).toBe('model: x\ngo')
  expect(unwrapped('<teammate-message teammate_id="a">\r\nmodel: x\r\ngo\r\n</teammate-message>')).toBe('model: x\r\ngo')
  const unclosed = '<teammate-message a="1">x'.repeat(50_000)
  const started = performance.now()
  expect(unwrapped(unclosed)).toBe(unclosed)
  expect(performance.now() - started).toBeLessThan(1000)
  // Nested or stray envelopes are not unwrapped at all.
  const nested = '<teammate-message a="1"><teammate-message b="2">x</teammate-message></teammate-message>'
  expect(unwrapped(nested)).toBe(nested)
})

// As Claude Code 2.1.310 resumes an agent that answered, captured from a live SendMessage.
const resumed = (message: string) =>
  `The coordinator sent a message while you were working:\n${message}\n\nAddress this before completing your current task.`

test('a follow-up SendMessage reaches the harness unwrapped, so its prompt lines and slash commands lead', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: resumed('model: gpt-6-luna\n/compact') })
  await run($)
  expect(spawns[0]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6-luna' })
  expect(taskOf(spawns[0]?.input)).toBe('/compact')
})

test('only the whole coordinator wrapper is taken off; a message quoting it is left as written', () => {
  expect(unwrapped(resumed('Reply with TWO.'))).toBe('Reply with TWO.')
  const quoted = `Look: ${resumed('x')}`
  expect(unwrapped(quoted)).toBe(quoted)
  const unended = 'The coordinator sent a message while you were working:\nx'
  expect(unwrapped(unended)).toBe(unended)
})

test('a refused model is matched to the offered ones that share its name parts, closest first', () => {
  const offered = [
    'acme/beam-free',
    'acme/deepseek-v4.1-flash-free',
    'router/deepseek/deepseek-v4-flash',
    'acme/glm-5.3-flash-free',
    'router/~anthropic/claude-fable-latest',
  ]
  expect(nearestModels('acme/deepseek-v4-free', offered)).toEqual([
    'acme/deepseek-v4.1-flash-free',
    'acme/beam-free',
    'router/deepseek/deepseek-v4-flash',
  ])
  // The provider alone matches nothing: every acme model shares it.
  expect(nearestModels('acme/zzz', offered)).toEqual([])
  expect(nearestModels('gpt-6-luna', [])).toEqual([])
  // A tie on name parts goes to the longest common start.
  expect(nearestModels('gpt-6-lunar', ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'])[0]).toBe('gpt-6-luna')
})

test("a tools line takes only the harness's own values", () => {
  expect(promptOf('tools: write\ngo', codex)).toEqual({ prompt: 'go', tools: 'write' })
  expect(promptOf('tools: edit\ngo', codex).error).toContain('read, write')
  expect(promptOf('tools: research\ngo', pi).error).toContain('read, write')
})

// A brief file at /briefs/shared.md, and the sizes and kinds other paths report.
function briefFiles(on: TestOn, files: Record<string, { text?: string; size?: number; kind?: 'file' | 'dir' }>) {
  onStat(on, (path) => {
    if (path === '/briefs/missing.md') throw new Error('ENOENT')
    const file = files[path]
    if (file === undefined) return undefined
    return { value: { kind: file.kind ?? 'file', size: file.size ?? file.text?.length ?? 0, mtimeMs: 0, isLink: false } }
  })
  onRead(on, (path) => {
    const text = files[path]?.text
    return text === undefined ? undefined : { value: text }
  })
}

// A drive brief at C:/briefs/shared.md, matched by its end: off Windows the engine resolves the path
// under the working folder.
function driveBrief(on: TestOn, platform: 'windows' | 'linux' | 'macos' | 'wsl') {
  // Only the platform is read.
  on('session.info', () => ({ value: { platform } as unknown as SessionInfo }))
  const ours = (path: string) => path.replace(/\\/g, '/').endsWith('briefs/shared.md')
  onStat(on, (path) => (ours(path) ? { value: { kind: 'file', size: 9, mtimeMs: 0, isLink: false } } : undefined))
  onRead(on, (path) => (ours(path) ? { value: 'From C:.\n' } : undefined))
}

test('on Windows a brief at a drive path is read', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  driveBrief(on, 'windows')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'brief: C:/briefs/shared.md\nreview a.ts' })
  await run($)
  expect(taskOf(spawns[0]?.input)).toBe('From C:.\n\nreview a.ts')
})

for (const platform of ['linux', 'macos', 'wsl'] as const)
  test(`on ${platform} a brief at a drive path is refused as not absolute, and runs nothing`, async ($, on) => {
    const spawns: Spawn[] = []
    arrange(on, spawns, split(lines))
    driveBrief(on, platform)
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'brief: C:/briefs/shared.md\nreview a.ts' })
    const { result } = await run($)
    expect(spawns).toEqual([])
    expect(result.answer).toContain('a drive path such as C:/ is absolute only on Windows')
  })

test('a brief line is parsed as an absolute path, and refused when relative or holding a space', () => {
  expect(promptOf('tools: read\nbrief: /briefs/shared.md\nreview a.ts', codex)).toEqual({
    prompt: 'review a.ts',
    tools: 'read',
    brief: '/briefs/shared.md',
  })
  expect(promptOf('codex-brief: /b.md\ngo', codex).brief).toBe('/b.md')
  expect(promptOf('brief: briefs/shared.md\ngo', codex).error).toBe(
    'Invalid codex prompt line "brief: briefs/shared.md": brief must be an absolute path, starting with / or, on Windows, a drive such as C:/.',
  )
  expect(promptOf('brief: /my briefs/a.md\ngo', codex).error).toContain('expected one absolute path with no spaces.')
})

test('option lines ending in CRLF, or mixed with LF, are read for both harnesses, and the task keeps its text', () => {
  for (const adapter of [codex, pi]) {
    const model = adapter === pi ? 'google/gemini-2.5-flash' : 'gpt-6-luna'
    const crlf = promptOf(`model: ${model}\r\ntools: read\r\nthinking: high\r\nreview a.ts\r\nthen b.ts`, adapter)
    expect(crlf).toEqual({ prompt: 'review a.ts\nthen b.ts', model, tools: 'read', thinking: 'high' })
    const mixed = promptOf(`tools: read\nmodel: ${model}\r\nreview a.ts`, adapter)
    expect(mixed).toEqual({ prompt: 'review a.ts', model, tools: 'read' })
    expect(promptOf(`${adapter.name}-help\r\n`, adapter).help).toBe(true)
  }
})

test('a CRLF tools: write reaches pi as writable, and the task without the line', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\r\ngo' })
  await run($)
  expect(isMarked(spawns[0]?.input)).toBe(true)
  expect(spawns[0]?.input?.split('\n').slice(1).join('\n')).toBe('go')
})

test('a brief line takes a Windows drive path, with either slash, and refuses a drive-relative one', () => {
  expect(promptOf('brief: C:/briefs/shared.md\ngo', codex).brief).toBe('C:/briefs/shared.md')
  expect(promptOf('brief: d:\\briefs\\shared.md\ngo', codex).brief).toBe('d:\\briefs\\shared.md')
  expect(promptOf('brief: C:briefs.md\ngo', codex).error).toContain('must be an absolute path')
  expect(isAbsolutePath('/briefs/a.md')).toBe(true)
  expect(isAbsolutePath('C:/a.md')).toBe(true)
  expect(isAbsolutePath('C:\\a.md')).toBe(true)
  expect(isAbsolutePath('briefs/a.md')).toBe(false)
  expect(isAbsolutePath('C:a.md')).toBe(false)
})

test("a brief file's text goes before the message's task, for that message only", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  briefFiles(on, { '/briefs/shared.md': { text: 'Shared context.\nRules.\n' } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'brief: /briefs/shared.md\nreview a.ts' })
  await run($)
  expect(taskOf(spawns[0]?.input)).toBe('Shared context.\nRules.\n\nreview a.ts')
  expect(store.record('a1')?.choice).toBeUndefined()
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and b.ts' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(taskOf(spawns[1]?.input)).toBe('and b.ts')
})

test('a brief line naming a missing, oversized or unreadable file, or a folder, is refused with the help and runs nothing', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  briefFiles(on, {
    '/briefs/big.md': { size: BRIEF_BYTES + 1 },
    '/briefs/locked.md': { size: 3 },
    '/briefs': { kind: 'dir' },
  })
  const cases: [string, string][] = [
    ['/briefs/missing.md', 'no file is there.'],
    ['/briefs/big.md', `it is ${BRIEF_BYTES + 1} bytes; a brief is at most ${BRIEF_BYTES}.`],
    ['/briefs/locked.md', 'it could not be read.'],
    ['/briefs', 'it is not a file.'],
  ]
  for (const [index, [path, why]] of cases.entries()) {
    const turnId = `t${index + 1}`
    await $.turn.start({ turnId, agentId: 'a1', text: `brief: ${path}\ngo` })
    const { result } = await run($, { ...STEP, turnId })
    expect(result.answer).toBe(`Invalid codex prompt line "brief: ${path}": ${why}\n\n${HELP}`)
  }
  expect(spawns).toHaveLength(0)
})

test('a brief that grows past the cap after its stat is refused by the bytes read', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  briefFiles(on, { '/briefs/growing.md': { size: 3, text: `${'é'.repeat(BRIEF_BYTES / 2)}x` } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'brief: /briefs/growing.md\ngo' })
  const { result } = await run($)
  expect(spawns).toHaveLength(0)
  expect(result.answer).toStartWith(
    `Invalid codex prompt line "brief: /briefs/growing.md": it is larger than ${BRIEF_BYTES} bytes; a brief is at most ${BRIEF_BYTES}.`,
  )
})

for (const adapter of [codex, pi])
  test(`${adapter.name} parses repeated allow-mcp lines and rejects ambiguous server or tool names`, () => {
    expect(promptOf(`allow-mcp: fixture*/lookup\r\n${adapter.name}-allow-mcp: db-2/get_one\nlook`, adapter)).toEqual({
      prompt: 'look',
      allowMcp: ['fixture*/lookup', 'db-2/get_one'],
    })
    expect(promptOf('look\nallow-mcp: a/b', adapter)).toEqual({ prompt: 'look\nallow-mcp: a/b' })
    for (const bad of ['', 'a', '/read', 'a/', '*/read', 'a*b/read', 'a**/read', 'a/*', 'a/read*', 'a/b/c', 'a/b c/d', 'a/b,c/d', 'a /b'])
      expect(promptOf(`allow-mcp: ${bad}\nlook`, adapter).error).toContain('Use one server/tool per line')
  })
