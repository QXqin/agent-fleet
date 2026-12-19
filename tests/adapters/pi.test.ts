import type { SessionInfo } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { pi } from '../../hooks/adapters/pi'
import { arrange, fixturePath, gateLoads, inboxOf, isMarked, ROOT, run, runTurn, type Spawn, STEP, split } from '../helpers'

type TestOn = Parameters<TestBody>[1]

const CWD = '/work/repo'
// Captured from `pi -p --mode json` (OpenRouter GLM flash), trimmed to the fields read.
const CAPTURED = [
  { type: 'session', version: 3, id: 'cap', cwd: CWD },
  { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a.txt' } },
  {
    type: 'tool_execution_end',
    toolCallId: 'c1',
    toolName: 'read',
    result: { content: [{ type: 'text', text: 'hello\nworld\n' }] },
    isError: false,
  },
  {
    type: 'tool_execution_start',
    toolCallId: 'c2',
    toolName: 'edit',
    args: { edits: [{ newText: 'there', oldText: 'world' }], path: 'a.txt' },
  },
  {
    type: 'tool_execution_end',
    toolCallId: 'c2',
    toolName: 'edit',
    result: {
      content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in a.txt.' }],
      details: { diff: ' 1 hello\n-2 world\n+2 there', patch: '--- a.txt\n+++ a.txt\n@@ -1,2 +1,2 @@\n hello\n-world\n+there\n' },
    },
    isError: false,
  },
  { type: 'tool_execution_start', toolCallId: 'c3', toolName: 'write', args: { content: 'new', path: `${CWD}/b.txt` } },
  {
    type: 'tool_execution_end',
    toolCallId: 'c3',
    toolName: 'write',
    result: { content: [{ type: 'text', text: 'Successfully wrote to b.txt' }] },
    isError: false,
  },
  { type: 'tool_execution_start', toolCallId: 'c4', toolName: 'bash', args: { command: 'ls; exit 3', timeout: 30 } },
  { type: 'tool_execution_update', toolCallId: 'c4', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'a.txt\n' }] } },
  {
    type: 'tool_execution_end',
    toolCallId: 'c4',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'a.txt\nb.txt\n\n\nCommand exited with code 3' }], isError: true },
    isError: true,
  },
  { type: 'tool_execution_start', toolCallId: 'c5', toolName: 'mcp__radius__query', args: { q: 'x' } },
]

const INBOX = inboxOf('pi')
const EXTENSION = ['-e', `${ROOT}/pi-extension/gate.ts`]
const SESSION = ['--session-id', 'pi-a1']
// Every run has pi's built-in tools alone, and no MCP servers.
const TOOLS = ['--tools', 'read,bash,edit,write,grep,find,ls', '--no-mcp']
// A run that starts read-only also loads no project .pi resources; the gate holds its tools.
const READ_ONLY = ['-na']
const GATE_FILE = expect.stringMatching(/[\\/]\.claude[\\/]agent-fleet[\\/]gate[\\/]pi-a1-[0-9a-f]{12}\.key$/)
const ANSWER = [
  { type: 'session', version: 3, id: 'pi-a1', cwd: CWD },
  { type: 'message_start', message: { role: 'assistant', provider: 'google', model: 'gemini-2.5-flash' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'all ' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } },
  { type: 'message_end', message: { role: 'assistant', usage: { input: 3, output: 4, cacheRead: 1, cacheWrite: 2 } } },
]
const lines = `${ANSWER.map((e) => JSON.stringify(e)).join('\n')}\n`
// The agent a1 is a pi agent.
function arrangePi(on: TestOn, spawns: Spawn[], mode = 'default') {
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { harness: 'pi', mode })
  return store
}

test('a prompt starting with @ reaches pi as the message, not as a file argument', async ($, on) => {
  const spawns: Spawn[] = []
  arrangePi(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: '@README.md summarise this' })
  await run($)
  // No tools line: pi's reading tools only.
  expect(spawns[0]?.argv).toEqual(['pi', '-p', '--mode', 'json', ...EXTENSION, ...SESSION, ...TOOLS, ...READ_ONLY])
  expect(spawns[0]?.env).toEqual({ PI_INBOX: INBOX, FLEET_PI_GATE: GATE_FILE })
  expect(spawns[0]?.input).toBe('@README.md summarise this')
})

// What the gate does with the marker is the gate's (pi-extension/test/gate.test.mjs); the contact check runs
// these flags against the installed pi.
test('a tools: write message reaches pi under its gate with a write marker, and loads its project resources', async ($, on) => {
  const spawns: Spawn[] = []
  arrangePi(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  await run($)
  expect(spawns[0]?.argv).toEqual(['pi', '-p', '--mode', 'json', ...EXTENSION, ...SESSION, ...TOOLS])
  expect(isMarked(spawns[0]?.input)).toBe(true)
  expect(spawns[0]?.input?.split('\n').slice(1).join('\n')).toBe('go')
})

test("pi's answer sums every model call's tokens, and Claude Code still reads the last call's", async ($, on) => {
  const first = { type: 'message_end', message: { role: 'assistant', usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 2000 } } }
  const events = [...ANSWER.slice(0, 2), first, ...ANSWER.slice(1)]
  arrange(on, [], split(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`)).seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result, chunks } = await run($)
  const tokens = 'Worker tokens: 3,006 in (1 cached), 54 out, over 2 model calls.'
  expect(result.answer).toBe(`all done\n\n${tokens}\n\n— answered by pi, google/gemini-2.5-flash`)
  expect(JSON.stringify(chunks)).toContain(tokens)
  expect(result.usage).toEqual({
    model: 'google/gemini-2.5-flash',
    input_tokens: 3,
    output_tokens: 4,
    cache_read_input_tokens: 1,
    cache_creation_input_tokens: 2,
  })
})

test('the answer ends with the model pi reports', async ($, on) => {
  arrangePi(on, [])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toBe(
    'all done\n\nWorker tokens: 6 in (1 cached), 4 out, over 1 model call.\n\n— answered by pi, google/gemini-2.5-flash',
  )
})

test("a read-only message reaches pi with no write marker, and without the project's .pi resources or MCP servers", async ($, on) => {
  const spawns: Spawn[] = []
  arrangePi(on, spawns)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: read\nmodel: google/gemini-2.5-flash\nthinking: high\ngo' })
  await run($)
  const flags = [...SESSION, '--model', 'google/gemini-2.5-flash', ...TOOLS, ...READ_ONLY]
  expect(spawns[0]?.argv).toEqual(['pi', '-p', '--mode', 'json', ...EXTENSION, ...flags, '--thinking', 'high'])
  expect(isMarked(spawns[0]?.input)).toBe(false)
})

test('plan mode runs pi read-only whatever the tools line says', async ($, on) => {
  const spawns: Spawn[] = []
  arrangePi(on, spawns, 'plan')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  await run($)
  expect(spawns[0]?.argv.slice(-READ_ONLY.length)).toEqual(READ_ONLY)
  expect(isMarked(spawns[0]?.input)).toBe(false)
})

test('pi whose gate does not report itself loaded is stopped before it answers, and the answer says why', async ($, on) => {
  const spawns: Spawn[] = []
  arrangePi(on, spawns)
  gateLoads(on, false)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\ngo' })
  const { result } = await run($)
  expect(spawns).toHaveLength(1)
  expect(result.answer).toContain(
    "pi did not run: fleet's gate, which holds each pi message to read-only unless it says tools: write, did not report itself loaded",
  )
  expect(result.answer).not.toContain('all done')
})

test('pi that exits because its gate did not load says so, not that pi exited', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(
    on,
    spawns,
    [
      {
        stream: 'stderr',
        text: 'Error: Failed to load extension "/x/pi-extension/gate.ts": Extension path does not exist: /x/pi-extension/gate.ts\n',
      },
    ],
    1,
  )
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(result.answer).toContain(
    'pi did not run: fleet\'s gate, which holds each pi message to read-only unless it says tools: write, did not load (Failed to load extension "/x/pi-extension/gate.ts"',
  )
})

test('the session registers an agent type for each harness on PATH', async ($, on) => {
  const seen: unknown[] = []
  mock.env(on, { PATH: '/usr/bin:/opt/pi/bin', HOME: '/home/u' })
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) !== '/opt/pi/bin/pi') throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.register', (_, e) => {
    seen.push(e.name)
    return { value: { agent: `fleet:${e.name}` } }
  })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(seen).toEqual(['pi'])
})

test('on Windows the session finds a CLI as the model file check does: by PATHEXT, in a quoted PATH entry', async ($, on) => {
  const seen: unknown[] = []
  const asked: string[] = []
  mock.env(on, { PATH: 'C:\\bin;"C:\\Program Files\\pi"', PATHEXT: '.COM;.EXE;.CMD', HOME: 'C:\\Users\\u' })
  on('session.info', () => ({ value: { platform: 'windows' } as unknown as SessionInfo }))
  on('fs.stat', (_, e) => {
    asked.push(e.path)
    // The engine may resolve the path further; its end is what was asked for.
    if (!e.path.replace(/\\/g, '/').endsWith('Program Files/pi/pi.cmd')) throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.register', (_, e) => {
    seen.push(e.name)
    return { value: { agent: `fleet:${e.name}` } }
  })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(seen).toEqual(['pi'])
  // No extensionless name on Windows, and no quotes in a path.
  expect(asked.some((path) => /[\\/]pi$/.test(path) || path.includes('"'))).toBe(false)
})

test('pi needs a current Node too, for the step server, and says so instead of running', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines), 0, [], undefined, '20.19.0\n')
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await run($)
  expect(spawns).toHaveLength(0)
  expect(result.answer).toContain('fleet needs Node 22.18 or later on PATH to run pi, not 20.19.0')
})

test("pi's tool calls become rows: an edit as its patch's changed lines, a write as its lines, a failed command with its output", () => {
  const parse = pi.events()
  expect(CAPTURED.flatMap((e) => parse(JSON.stringify(e)))).toEqual([
    { k: 'call', id: 'c1', kind: 'read', title: 'Read a.txt', path: `${CWD}/a.txt` },
    { k: 'called', id: 'c1', output: 'hello\nworld', failed: false },
    { k: 'call', id: 'c2', kind: 'edit', title: 'Edit a.txt', path: `${CWD}/a.txt` },
    { k: 'called', id: 'c2', output: 'a.txt\n- world\n+ there', failed: false },
    { k: 'call', id: 'c3', kind: 'edit', title: 'Write b.txt', path: `${CWD}/b.txt` },
    { k: 'called', id: 'c3', output: 'b.txt\n+ new', failed: false },
    { k: 'call', id: 'c4', kind: 'execute', title: 'ls; exit 3' },
    { k: 'called', id: 'c4', output: 'a.txt\nb.txt\n\n\nCommand exited with code 3', failed: true },
    { k: 'call', id: 'c5', kind: 'other', title: 'mcp__radius__query: {"q":"x"}' },
  ])
})

test("an edit's removed line that starts with -- is a changed line, not the patch header", () => {
  const parse = pi.events()
  parse(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'e', toolName: 'edit', args: { path: 'a.md' } }))
  const patch = '--- a.md\n+++ a.md\n@@ -1 +1 @@\n--- old rule\n+--- new rule\n'
  expect(parse(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'e', toolName: 'edit', result: { details: { patch } } }))).toEqual([
    { k: 'called', id: 'e', output: 'a.md\n- -- old rule\n+ --- new rule', failed: false },
  ])
})

test('an edit whose patch has no hunk reports its text, not the patch header as changed lines', () => {
  const parse = pi.events()
  parse(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'e', toolName: 'edit', args: { path: 'a.md' } }))
  const result = { content: [{ type: 'text', text: 'No changes made to a.md.' }], details: { patch: '--- a.md\n+++ a.md\n' } }
  expect(parse(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'e', toolName: 'edit', result }))).toEqual([
    { k: 'called', id: 'e', output: 'No changes made to a.md.', failed: false },
  ])
})

test('a failed write reports its error, not lines that never landed', () => {
  const parse = pi.events()
  parse(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'w', toolName: 'write', args: { path: 'b.txt', content: 'new' } }))
  const result = { content: [{ type: 'text', text: 'EACCES: permission denied, open b.txt' }] }
  expect(parse(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'w', toolName: 'write', result, isError: true }))).toEqual([
    { k: 'called', id: 'w', output: 'EACCES: permission denied, open b.txt', failed: true },
  ])
})

test("a long failing command keeps its end, where the error and pi's exit code are", () => {
  const parse = pi.events()
  parse(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'bash', args: { command: 'npm test' } }))
  const passing = Array.from({ length: 200 }, (_, i) => `ok test ${i}`).join('\n')
  const text = `${passing}\nFAIL: assertion\n\n\nCommand exited with code 1`
  const [called] = parse(
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'b',
      toolName: 'bash',
      result: { content: [{ type: 'text', text }] },
      isError: true,
    }),
  )
  if (called?.k !== 'called') throw new Error('no called event')
  expect(called.output.startsWith('…')).toBe(true)
  expect(called.output.endsWith('FAIL: assertion\n\n\nCommand exited with code 1')).toBe(true)
  expect(called.failed).toBe(true)
})

test("pi's command ends the step with a call to fleet's tool, and the turn ends with its answer", async ($, on) => {
  const spawns: Spawn[] = []
  const events = [
    { type: 'message_start', message: { role: 'assistant', provider: 'openrouter', model: 'kimi' } },
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } },
    {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'a.txt' }] },
      isError: false,
    },
    { type: 'message_start', message: { role: 'assistant', provider: 'openrouter', model: 'kimi' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: 3, output: 4, cacheRead: 1, cacheWrite: 2 } } },
  ]
  const text = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`
  const store = arrange(on, spawns, [{ stream: 'stdout', text }])
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result, calls } = await runTurn($)
  expect(calls).toEqual([{ result: 'a.txt' }])
  expect(result.answer).toBe(
    'done\n\nWorker activity: ran 1 command (ls).\n\nWorker tokens: 6 in (1 cached), 4 out, over 1 model call.\n\n— answered by pi, openrouter/kimi',
  )
  expect(spawns).toHaveLength(1)
})

const MISSING_KEY = 'pi: starting\nNo API key found for google.\n'

test('a provider with no credential is a failure in plain words that says what to do', async ($, on) => {
  const store = arrange(on, [], [{ stream: 'stderr', text: MISSING_KEY }], 1)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  expect(result.answer).toContain('pi has no credential for google, so the model did not run.')
  expect(result.answer).toContain('/login')
  expect(result.answer).toContain('`model:` line')
  expect(result.answer).not.toContain('exited with')
})

test('the missing-credential message names any provider, with or without the final period', () => {
  const failure = (stderr: string) => pi.failure({ code: 1, signal: null }, stderr)?.message
  expect(failure('No API key found for openrouter')).toContain('no credential for openrouter,')
  expect(failure('No API key found for amazon-bedrock.\n')).toContain('no credential for amazon-bedrock,')
})

test('any other pi failure keeps the raw exit and stderr', async ($, on) => {
  expect(pi.failure({ code: 1, signal: null }, 'Error: rate limited\n')).toBeUndefined()
  expect(pi.failure({ code: 0, signal: null }, MISSING_KEY)).toBeUndefined()
  // pi got as far as its session line, so its gate was checked: the failure is pi's own.
  const header = { stream: 'stdout' as const, text: `${JSON.stringify({ type: 'session', version: 3, id: 'pi-a1', cwd: '/work' })}\n` }
  const store = arrange(on, [], [header, { stream: 'stderr', text: 'Error: rate limited\n' }], 1)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  expect(result.answer).toContain('pi exited with 1.\nError: rate limited')
})

test('pi that exits before printing anything did not start its task, and the answer says so with its stderr', async ($, on) => {
  const store = arrange(on, [], [{ stream: 'stderr', text: 'Error: out of memory\n' }], 1)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  expect(result.answer).toContain(
    "pi did not run: it exited before fleet's gate reported itself loaded, so its task never started.\nError: out of memory",
  )
})

const PI_SPAWN = {
  tool_use_id: 'toolu_pi_spawn',
  subagentType: 'fleet:pi',
  prompt: 'go',
  description: 'd',
  provider: { plugin: 'engine' as const, tier: 'core' as const },
  parentModel: 'haiku',
  background: true,
  fork: false,
}

test("pi gets the agent's name in FLEET_AGENT_NAME on each turn and when the agent is continued", async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await $.agent.spawn({ ...PI_SPAWN, name: 'worker-a' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'again' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  await $.agent.spawn({ ...PI_SPAWN, tool_use_id: 'toolu_pi_resume', prompt: 'more', resume: { agentId: 'a1' } })
  await $.turn.start({ turnId: 't3', agentId: 'a1', text: 'more' })
  await run($, { ...STEP, turnId: 't3', messageCount: 3 })
  expect(spawns.map((s) => s.env)).toEqual(
    [0, 1, 2].map(() => ({ PI_INBOX: INBOX, FLEET_PI_GATE: GATE_FILE, FLEET_AGENT_NAME: 'worker-a' })),
  )
})

test('pi started for an agent with no name and no model gets neither FLEET_AGENT_NAME nor FLEET_AGENT_MODEL', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  await $.agent.spawn(PI_SPAWN)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env).toEqual({ PI_INBOX: INBOX, FLEET_PI_GATE: GATE_FILE })
})
