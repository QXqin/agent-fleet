import type { AgentInfo, SessionMessage, TurnStepChunk } from 'claude-code'
import { expect, mock, type TestBody } from 'claude-code/testing'
import { readyProof } from '../hooks/gate'
import type { AgentRecord } from '../hooks/record'
import { WORKER_NOTE_BREAK } from '../hooks/turn'
import type { World } from '../hooks/world'

type TestDollar = Parameters<TestBody>[0]
type TestOn = Parameters<TestBody>[1]

export const STEP = { turnId: 't1', index: 0, model: 'haiku', messageCount: 1, agentId: 'a1' }
// The plugin folder as the engine names it: a file URL's path, without the slash before a Windows drive.
const root = new URL('..', (import.meta as ImportMeta & { url: string }).url).pathname.replace(/\/$/, '').replace(/^\/([A-Za-z]:)/, '$1')
export const ROOT = /^[A-Za-z]:/.test(root) ? root.replaceAll('/', '\\') : root
export const STUB = {
  name: 'stub',
  bin: 'stub',
  about: 'stub CLI agent.',
  tools: { read: 'stub reads only.', write: 'stub edits files.' },
  thinking: ['low', 'high'],
} as const
// The person's task in a relay input, without the worker note a new session's first prompt opens with.
export const taskOf = (input: string | undefined) => input?.split(WORKER_NOTE_BREAK).at(-1)
export type Spawn = { argv: string[]; input: string | undefined; env?: Record<string, string>; cwd?: string }
export type Write = { path: string; text: string }
export const AGENT: AgentInfo = {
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
}
// The pinned codex-acp, which bottom() reports as installed.
export const INSTALL = '/home/u/.claude/agent-fleet/acp/codex-acp-2.6.0'
export const ENTRY = `${INSTALL}/node_modules/@agentclientprotocol/codex-acp/dist/index.js`
// The package file that pins codex-acp's version, which names its install folder.
// Windows resolves the tests' /home, /work and /opt fixtures on the current drive before fs hooks see them.
export const fixturePath = (path: string) => path.replaceAll('\\', '/').replace(/^[A-Za-z]:(?=\/(?:home|work|opt|tmp|briefs)(?:\/|$))/, '')
export const PIN_PATH = '/relay/codex-acp/package.json'
export const PIN_FILE = JSON.stringify({ dependencies: { '@agentclientprotocol/codex-acp': INSTALL.split('-').at(-1) } })
type Read = (path: string) => { value: string } | undefined
const otherReads = new WeakMap<object, Read>()
// A test's own file reads, beside the pin file that pinRead answers.
export const onRead = (on: TestOn, read: Read) => void otherReads.set(on, read)
// Answers the pin file; every other path goes to onRead's reader, else to the next hook.
// A gate key file reads as its gate left it (see bottom).
export const pinRead = (on: TestOn) =>
  on('fs.read', async (_, e, next) => {
    const key = gateKeys.get(on)?.get(fixturePath(e.path))
    if (key !== undefined) return { value: gateLoaded.get(on) === false ? `${key}\n` : `ready ${await readyProof(key)}\n` }
    return fixturePath(e.path).endsWith(PIN_PATH) ? { value: PIN_FILE } : (otherReads.get(on)?.(fixturePath(e.path)) ?? next(e))
  })
type Stat = (
  path: string,
) => { value: { kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean; realPath?: string } } | undefined
const otherStats = new WeakMap<object, Stat>()
// A test's own stats, beside the ones bottom() answers; a path it gives no answer for goes to the next hook.
export const onStat = (on: TestOn, stat: Stat) => void otherStats.set(on, stat)
export const SID = 'codex-s1'
// The relay's lines for a codex session's text, as relay/relay.mjs writes them.
export const say = (messageId: string, text: string) => ({
  sessionId: SID,
  update: { content: { text, type: 'text' }, messageId, sessionUpdate: 'agent_message_chunk' },
})
export const done = (usage = { inputTokens: 3, outputTokens: 4, cachedReadTokens: 1, cachedWriteTokens: 2 }) => [
  { relay: 'prompt_done', stopReason: 'end_turn', usage: { totalTokens: 10, thoughtTokens: 0, ...usage } },
  { relay: 'done', stopReason: 'end_turn' },
]
const EVENTS = [
  { relay: 'session', sessionId: SID },
  { relay: 'model', name: 'gpt-6.1-sol' },
  { relay: 'steered' },
  say('m1', 'all '),
  say('m1', 'done'),
  ...done(),
]

export async function run($: TestDollar, step: typeof STEP = STEP) {
  const chunks: TurnStepChunk[] = []
  const stream = $.turn.step(step)
  for (;;) {
    const step = await stream.next()
    if (step.done) return { chunks, result: step.value }
    chunks.push(step.value)
  }
}

// Runs a turn to its end as the engine would: each step that ends with a call to fleet's tool gets the
// call answered through tool.call, then the next step. calls: what each answer said.
export async function runTurn($: TestDollar, step: typeof STEP = STEP) {
  const chunks: TurnStepChunk[] = []
  const calls: unknown[] = []
  for (let index = step.index; ; index += 1) {
    const done = await run($, { ...step, index })
    chunks.push(...done.chunks)
    const tool = done.chunks.find((c) => c.kind === 'tool')
    if (done.result.stopReason !== 'tool_use' || tool?.kind !== 'tool' || tool.name !== 'mcp__plugin_fleet_step__step')
      return { chunks, result: done.result, calls }
    const input = done.chunks.find((c) => c.kind === 'input')
    const args = input?.kind === 'input' ? (JSON.parse(input.json) as Record<string, unknown>) : {}
    calls.push(await $.tool.call({ tool: tool.name, tool_use_id: tool.id, ...args } as never))
  }
}

export function expectCodexSpawn(spawn: Spawn | undefined, root: string) {
  expect(spawn?.argv).toEqual(['node', `${root}/relay/relay.mjs`, '--', 'node', ENTRY])
  expect(spawn?.env).toMatchObject({ RELAY_INBOX: inboxOf('codex'), CODEX_PATH: 'codex' })
}

export const ENV = { TMPDIR: '/tmp', HOME: '/home/u' }

// pi's gate as fleet sees it from outside: a key file fleet writes, which the gate, once loaded,
// overwrites with its ready proof. gateLoads(on, false): a pi run whose gate never loads. What the gate
// itself does with messages and tool calls is tested on the gate (pi-extension/test/gate.test.mjs).
const GATE_KEY = /[\\/]gate[\\/][^\\/]+\.key$/
const gateLoaded = new WeakMap<object, boolean>()
const gateKeys = new WeakMap<object, Map<string, string>>()
const removedBy = new WeakMap<object, string[]>()
// The files a test's run removed: its inbox and its gate key, at the run's end.
export const removed = (on: TestOn) => removedBy.get(on) ?? []
export const gateLoads = (on: TestOn, loads: boolean) => void gateLoaded.set(on, loads)
// The marker fleet put on a prompt or a steer, or undefined: the gate checks the mac.
export const MARKED = /^fleet-gate: write [0-9a-f]{32} [0-9a-f]{64}\n/
export const isMarked = (text: string | undefined) => MARKED.test(text ?? '')

export function bottom(on: TestOn, writes?: Write[] | 'reject', env: Record<string, string> = ENV, version = NODE.stdout) {
  mock.env(on, env)
  on('agent.list', () => ({ value: [AGENT] }))
  const gates = new Map<string, string>()
  gateKeys.set(on, gates)
  on('fs.write', (_, e) => {
    if (writes === 'reject') throw new Error('EROFS')
    writes?.push({ path: fixturePath(e.path), text: e.text })
    if (GATE_KEY.test(fixturePath(e.path))) gates.set(fixturePath(e.path), e.text.trim())
    return { value: undefined }
  })
  const gone: string[] = []
  removedBy.set(on, gone)
  on('fs.remove', (_, e) => {
    gone.push(fixturePath(e.path))
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e, next) => next(e))
  node(on, version)
  // codex-acp is installed; no folder holds a project .codex.
  on('fs.stat', (_, e, next) => {
    if (fixturePath(e.path) === ENTRY) return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
    if (fixturePath(e.path).endsWith('/.codex')) throw new Error('ENOENT')
    return otherStats.get(on)?.(fixturePath(e.path)) ?? next(e)
  })
  pinRead(on)
  // The record a1's spawn left: an agent with none would run read-only, its mode unknown.
  return agentStore(on, { a1: { harness: 'codex' } })
}

// A run's inbox: its own file under the private inbox folder, named for the harness, the agent and the run.
export const INBOX_FILE = (harness: string, home = '/home/u') =>
  new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.claude/agent-fleet/inbox/${harness}-a1-[0-9a-f]{12}\\.jsonl$`)
export const inboxOf = (harness: string, home?: string) => expect.stringMatching(INBOX_FILE(harness, home))
export const isInbox = (harness: string, path: string) => INBOX_FILE(harness).test(path)

// The commands that made fleet's folders private, by test.
export const privateCalls = new WeakMap<object, string[][]>()
// Tests whose folders cannot be made private.
export const privateFails = new WeakSet<object>()
// Every harness checks Node first, for the step server: a current one, and anything else run passes on.
export const NODE = { exitCode: 0, stdout: '26.12.1\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
export function node(on: TestOn, version = NODE.stdout) {
  on('process.run', (_, e, next) => {
    if (e.argv[0] === 'node') return { value: { ...NODE, stdout: version } }
    // fleet makes its run-file folders private (hooks/private.ts).
    if (e.argv[0] === 'chmod' || e.argv[0] === 'icacls') {
      privateCalls.get(on)?.push([...e.argv])
      return { value: { ...NODE, stdout: '', exitCode: privateFails.has(on) ? 1 : 0, stderr: privateFails.has(on) ? 'denied' : '' } }
    }
    return next(e)
  })
}

export function arrange(
  on: TestOn,
  spawns: Spawn[],
  pieces: { stream: 'stdout' | 'stderr'; text: string }[],
  code = 0,
  rows: SessionMessage[] = [],
  writes?: Write[] | 'reject',
  version = NODE.stdout,
) {
  const store = bottom(on, writes, ENV, version)
  on('session.messages', () => ({ value: rows }))
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env, ...(e.cwd ? { cwd: e.cwd } : {}) })
    yield* pieces
    return { value: { code, signal: null } }
  })
  return store
}

export const split = (text: string) => [
  { stream: 'stdout' as const, text: text.slice(0, 40) },
  { stream: 'stdout' as const, text: text.slice(40) },
]
export const lines = `${EVENTS.map((e) => JSON.stringify(e)).join('\n')}\n`

const HALF = [
  { relay: 'session', sessionId: SID },
  { relay: 'model', name: 'gpt-6.1-sol' },
  { relay: 'steered' },
  say('m1', 'half an answer'),
]

export function hang(on: TestOn, spawns: Spawn[], writes?: Write[], env: Record<string, string> = ENV, events: unknown[] = HALF) {
  bottom(on, writes, env)
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* (_, e, next) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield { stream: 'stdout' as const, text: `${events.map((event) => JSON.stringify(event)).join('\n')}\n` }
    await new Promise<void>((resolve) => {
      if (next.signal.aborted) resolve()
      else next.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return { value: { code: 0, signal: null } }
  })
}

export function hold(on: TestOn, spawns: Spawn[], writes: Write[], before: unknown[], after: unknown[], env: Record<string, string> = ENV) {
  bottom(on, writes, env)
  on('session.messages', () => ({ value: [] }))
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  on('process.spawn', async function* (_, e) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    yield { stream: 'stdout' as const, text: `${before.map((event) => JSON.stringify(event)).join('\n')}\n` }
    await released
    yield { stream: 'stdout' as const, text: `${after.map((event) => JSON.stringify(event)).join('\n')}\n` }
    return { value: { code: 0, signal: null } }
  })
  return { release }
}

// A World for a test that drives fleet's functions without the engine: what a fresh register makes.
export function testWorld(given: Partial<World> = {}): World {
  return {
    adapters: new Map(),
    latest: new Set(),
    timeoutMinutes: 30,
    named: new Map(),
    modelText: '',
    registered: new Set(),
    turns: new Map(),
    seeds: new Map(),
    starting: new Set(),
    resuming: new Map(),
    resumes: 0,
    turnTerms: new Map(),
    spawnWatch: new Set(),
    records: new Map(),
    installs: new Map(),
    others: new Set(),
    inboxes: new Map(),
    activity: new Map(),
    rows: new Map(),
    channels: new Map(),
    nested: new Map(),
    spawns: new Map(),
    tool: 'mcp__plugin_fleet_step__step',
    jobs: new Map(),
    calls: new Map(),
    ...given,
  }
}

// Agent records as the store holds them, for a test that starts where another process left off. Writes
// to the store are kept in `written`, by key.
export function agentStore(on: TestOn, records: Record<string, Partial<AgentRecord> & { harness: string }> = {}) {
  const held = new Map<string, unknown>(
    Object.entries(records).map(([id, record]) => [`agent:${id}`, { handback: false, mode: 'default', ...record }]),
  )
  // Only fleet's agent keys: a model list or anything else goes on to the test's own hooks, or none.
  const ours = (key: string) => key.startsWith('agent')
  on('store.get', (_, e, next) => (ours(e.key) ? { value: held.get(e.key) } : next(e)))
  on('store.set', (_, e, next) => {
    if (!ours(e.key)) return next(e)
    held.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e, next) => {
    if (!ours(e.key)) return next(e)
    held.delete(e.key)
    return { value: undefined }
  })
  return {
    record: (id: string) => held.get(`agent:${id}`) as AgentRecord | undefined,
    // What another process, or the spawn, left for this agent.
    seed: (id: string, record: Partial<AgentRecord>) => {
      held.set(`agent:${id}`, { handback: false, mode: 'default', harness: 'codex', ...(held.get(`agent:${id}`) as object), ...record })
    },
    held,
  }
}
