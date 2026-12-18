// What a run leaves behind, and when its task may start: pi's start handshake as fleet plays it, run files
// in private folders, an inbox per run, resumes that overlap, notices across a restart, and nothing kept
// for agents fleet does not run. The gate's own side of the handshake is in pi-extension/test.
import type { SessionInfo } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { goProof } from '../hooks/gate'
import { closeInbox, type Inbox, openInbox, steer } from '../hooks/steer'
import {
  arrange,
  bottom,
  gateLoads,
  isMarked,
  lines,
  privateCalls,
  privateFails,
  removed,
  run,
  runTurn,
  SID,
  type Spawn,
  STEP,
  split,
  type Write,
} from './helpers'

const GATE_FILE = /[\\/]\.claude[\\/]agent-fleet[\\/]gate[\\/]pi-a1-[0-9a-f]{12}\.key$/
const HEADER = { stream: 'stdout' as const, text: `${JSON.stringify({ type: 'session', version: 3, id: 'pi-a1', cwd: '/work' })}\n` }
const ANSWER = [
  { type: 'message_start', message: { role: 'assistant', provider: 'google', model: 'gemini-2.5-flash' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } },
  { type: 'message_end', message: { role: 'assistant', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } },
]
const piLines = [HEADER, { stream: 'stdout' as const, text: `${ANSWER.map((e) => JSON.stringify(e)).join('\n')}\n` }]

// The three states of a pi run's start, as fleet's writes show them: the key, then (the gate's proof being
// there at pi's first line) the go; with no proof, no go.
test('pi starts only through the handshake: key file, ready proof checked at the first line, then the go', async ($, on) => {
  const writes: Write[] = []
  const store = arrange(on, [], piLines, 0, [], writes)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  const gateWrites = writes.filter((w) => GATE_FILE.test(w.path))
  expect(gateWrites).toHaveLength(2)
  const key = gateWrites[0]?.text.trim() ?? ''
  expect(key).toMatch(/^[0-9a-f]{64}$/)
  expect(gateWrites[1]?.text.trim()).toBe(await goProof(key))
  expect(result.answer).toContain('done')
  // The key is gone with the run.
  expect(removed(on).filter((path) => GATE_FILE.test(path))).toHaveLength(1)
})

test('a gate that has not proven itself gets no go, and the run stops before its task', async ($, on) => {
  const writes: Write[] = []
  const store = arrange(on, [], piLines, 0, [], writes)
  store.seed('a1', { harness: 'pi' })
  gateLoads(on, false)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  expect(writes.filter((w) => GATE_FILE.test(w.path))).toHaveLength(1)
  expect(result.answer).toContain('did not report itself loaded, so its task never started')
  expect(result.answer).not.toContain('done')
})

test('pi that prints nothing is stopped after two minutes, before its task, with no go', async ($, on) => {
  const clock = mock.clock(on)
  const writes: Write[] = []
  const spawns: Spawn[] = []
  const store = bottom(on, writes)
  store.seed('a1', { harness: 'pi' })
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* (_, e, next) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    await new Promise<void>((resolve) => next.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { value: { code: null, signal: 'SIGTERM' } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = run($)
  await clock.settle()
  await clock.advance(120_000)
  const { result } = await pending
  expect(result.answer).toContain('pi did not run: it printed nothing for 120 seconds')
  expect(writes.filter((w) => GATE_FILE.test(w.path))).toHaveLength(1)
})

test("a pi run's gate and inbox folders are made private before the key is written: 0700", async ($, on) => {
  const calls: string[][] = []
  privateCalls.set(on, calls)
  const writes: Write[] = []
  const store = arrange(on, [], piLines, 0, [], writes)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await runTurn($)
  expect(calls).toContainEqual(['chmod', '700', '/home/u/.claude/agent-fleet/gate'])
  expect(calls).toContainEqual(['chmod', '700', '/home/u/.claude/agent-fleet/inbox'])
})

test('on Windows the folders are made private by an ACL that keeps this user alone', async ($, on) => {
  const calls: string[][] = []
  privateCalls.set(on, calls)
  const store = bottom(on, [], { HOME: '/home/w', USERNAME: 'u', USERDOMAIN: 'PC' })
  store.seed('a1', { harness: 'pi' })
  on('session.info', () => ({ value: { platform: 'windows' } as unknown as SessionInfo }))
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* () {
    yield* piLines
    return { value: { code: 0, signal: null } }
  })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await runTurn($)
  expect(calls.find((call) => call[1]?.endsWith('gate'))).toEqual([
    'icacls',
    '/home/w/.claude/agent-fleet/gate',
    '/inheritance:r',
    '/grant:r',
    'PC\\u:(OI)(CI)F',
  ])
})

test('a gate folder that cannot be made private stops the run, and leaves no inbox for a message to be "delivered" to', async ($, on) => {
  const spawns: Spawn[] = []
  privateFails.add(on)
  const store = arrange(on, spawns, piLines)
  store.seed('a1', { harness: 'pi' })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const { result } = await runTurn($)
  expect(spawns).toEqual([])
  expect(result.answer).toContain('pi did not run: fleet could not make /home/u/.claude/agent-fleet/gate private to you')
  // No run is listening: the message goes on to the engine as a follow-up.
  const sent = await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'are you there?', tool_use_id: 's' }).catch((e: unknown) => e)
  expect(JSON.stringify(sent)).not.toContain('Delivered to the running pi agent')
})

test('key files a crash left are swept once over an hour old; a young one stays', async ($, on) => {
  const store = arrange(on, [], piLines)
  store.seed('a1', { harness: 'pi' })
  const now = 10 * 60 * 60 * 1000
  mock.clock(on, { now })
  on('fs.list', () => ({
    value: [
      { name: 'pi-x-000000000000.key', kind: 'file', size: 64, mtimeMs: now - 2 * 60 * 60 * 1000, isLink: false },
      { name: 'pi-y-111111111111.key', kind: 'file', size: 64, mtimeMs: now - 60 * 1000, isLink: false },
      { name: '.private', kind: 'file', size: 0, mtimeMs: 0, isLink: false },
    ],
  }))
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await runTurn($)
  const gone = removed(on)
  expect(gone).toContain('/home/u/.claude/agent-fleet/gate/pi-x-000000000000.key')
  expect(gone).not.toContain('/home/u/.claude/agent-fleet/gate/pi-y-111111111111.key')
  expect(gone).not.toContain('/home/u/.claude/agent-fleet/gate/.private')
})

// The inbox's own life, on an engine whose writes can be held.
function heldFs() {
  const files = new Map<string, string>()
  const held: (() => void)[] = []
  let holding = false
  const $ = {
    env: { get: async (name: string) => (name === 'HOME' ? '/home/u' : undefined) },
    process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    session: { info: async () => ({ platform: 'linux' }) },
    clock: { now: async () => 0 },
    fs: {
      write: async (path: string, text: string) => {
        if (holding && path.endsWith('.jsonl') && text !== '') await new Promise<void>((resolve) => held.push(resolve))
        files.set(path, text)
      },
      remove: async (path: string) => void files.delete(path),
      list: async () => [],
    },
  }
  const release = () => {
    holding = false
    for (const go of held.splice(0)) go()
  }
  return { $: $ as never, files, hold: () => (holding = true), release }
}

test("each run has its own inbox: a write the last run left unfinished lands in that run's file, not the new one", async () => {
  const fs = heldFs()
  const inboxes = new Map<string, Inbox>()
  const old = (await openInbox(fs.$, 'codex', 'a1', inboxes)) as Inbox
  fs.hold()
  const late = steer(fs.$, old, 'first')
  // The write is under way when the run ends.
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  const closing = closeInbox(fs.$, old, 'a1', inboxes)
  const fresh = (await openInbox(fs.$, 'codex', 'a1', inboxes)) as Inbox
  expect(fresh.path).not.toBe(old.path)
  expect(inboxes.get('a1')).toBe(fresh)
  fs.release()
  await late
  await closing
  // The old file got its write, then went, after it: the new one has its own lines only.
  expect(fs.files.has(old.path)).toBe(false)
  expect(fs.files.get(fresh.path)).toBe('')
  await steer(fs.$, fresh, 'new')
  expect(fs.files.get(fresh.path)).toBe(`${JSON.stringify('new')}\n`)
  // A closed inbox takes nothing, and leaves the map's new entry alone.
  await expect(steer(fs.$, old, 'too late')).rejects.toThrow('its run has ended')
  await closeInbox(fs.$, old, 'a1', inboxes)
  expect(inboxes.get('a1')).toBe(fresh)
})

// Two resumes of one agent under way at once: each turn's steps read the terms of the resume that started it.
for (const harness of ['codex', 'pi'] as const)
  test(`overlapping ${harness} resumes: the first one's turn steps with its own mode while a plan-mode resume is undecided`, async ($, on) => {
    const spawns: Spawn[] = []
    const store = bottom(on, [])
    store.seed('a1', { harness, mode: 'default', session: SID })
    on('session.messages', () => ({ value: [] }))
    on('process.spawn', async function* (_, e) {
      spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
      yield* harness === 'pi' ? piLines : split(lines)
      return { value: { code: 0, signal: null } }
    })
    let releaseSecond!: () => void
    const secondHeld = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    on('agent.spawn', async (_, e) => {
      if (e.permissionMode === 'plan') {
        // The second resume: undecided while the first resume's turn steps, then denied.
        await secondHeld
        return { deny: 'busy' }
      }
      await $.turn.start({ turnId: 't-first', agentId: 'a1', text: 'tools: write\ngo on' })
      return { model: 'haiku', agentId: 'a1' }
    })
    const spawn = (permissionMode: string) =>
      $.agent.spawn({
        tool_use_id: `toolu_${permissionMode}`,
        subagentType: `fleet:${harness}`,
        prompt: 'tools: write\ngo on',
        description: 'd',
        provider: { plugin: 'engine', tier: 'core' },
        parentModel: 'haiku',
        permissionMode,
        background: true,
        fork: false,
        resume: { agentId: 'a1' },
      })
    await spawn('bypassPermissions')
    const second = spawn('plan')
    await runTurn($, { ...STEP, turnId: 't-first', messageCount: 3 })
    releaseSecond()
    await second
    // Bypass, not the undecided plan mode: codex writes in its sandbox, and pi's write message is marked.
    if (harness === 'codex') expect(spawns[0]?.env).toMatchObject({ RELAY_AGENT_MODE: 'workspace-write', RELAY_POLICY: 'deny' })
    else expect(isMarked(spawns[0]?.input)).toBe(true)
    expect(store.record('a1')?.mode).toBe('bypassPermissions')
  })
