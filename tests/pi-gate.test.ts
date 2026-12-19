// pi's tools line holds for its own message, whichever way the message comes: the first prompt, a steer,
// an interrupt, or one of several delivered together. fleet's part is the marker: a prompt or an inbox line
// opens with one exactly when its own message (or every message of a batch) says tools: write, outside
// plan mode. What the gate makes of markers is tested on the gate (pi-extension/test/gate.test.mjs).
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { bottom, isInbox, isMarked, run, runTurn, type Spawn, STEP, type Write } from './helpers'

type TestOn = Parameters<TestBody>[1]

const OPEN = [
  { type: 'session', version: 3, id: 'pi-a1', cwd: '/work' },
  { type: 'message_start', message: { role: 'assistant', provider: 'google', model: 'gemini-2.5-flash' } },
  { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'sleep 30' } },
]
const ANSWER = [
  { type: 'session', version: 3, id: 'pi-a1', cwd: '/work' },
  { type: 'message_start', message: { role: 'assistant', provider: 'google', model: 'gemini-2.5-flash' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } },
  { type: 'message_end', message: { role: 'assistant', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } },
]
const jsonl = (events: unknown[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`

// A pi agent whose first run works until an interrupt reaches its inbox (pi then exits, as an aborted print
// run does), and whose later runs answer at once.
function piWorld(on: TestOn, spawns: Spawn[], writes: Write[], mode = 'default') {
  let interrupted!: () => void
  const asked = new Promise<void>((resolve) => {
    interrupted = resolve
  })
  const store = bottom(
    on,
    new Proxy(writes, {
      get: (target, key) =>
        key === 'push'
          ? (write: Write) => {
              if (write.text.includes('"interrupt"')) interrupted()
              return target.push(write)
            }
          : target[key as keyof typeof target],
    }),
  )
  store.seed('a1', { harness: 'pi', mode })
  on('session.messages', () => ({ value: [] }))
  on('process.spawn', async function* (_, e, next) {
    spawns.push({ argv: [...e.argv], input: e.input, env: e.env })
    if (spawns.length === 1) {
      yield { stream: 'stdout' as const, text: jsonl(OPEN) }
      await Promise.race([asked, new Promise<void>((resolve) => next.signal.addEventListener('abort', () => resolve(), { once: true }))])
      return { value: { code: 1, signal: null } }
    }
    yield { stream: 'stdout' as const, text: jsonl(ANSWER) }
    return { value: { code: 0, signal: null } }
  })
  return store
}
// The inbox's lines as pi reads them, the last write's.
const inboxLines = (writes: Write[]) =>
  (writes.filter((w) => isInbox('pi', w.path) && w.text !== '').at(-1)?.text ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown)
const marked = (line: unknown) => typeof line === 'string' && isMarked(line)

test("a steer's own tools line decides its marker: write gets one, a plain or read steer none", async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  piWorld(on, spawns, writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\nedit a.ts' })
  const pending = runTurn($)
  await clock.settle()
  expect(isMarked(spawns[0]?.input)).toBe(true)
  for (const message of ['review it only', 'tools: read\nreview', 'tools: write\nnow fix b.ts', 'body\ntools: write'])
    await $.tool.call({ tool: 'SendMessage', to: 'a1', message, tool_use_id: `s-${message.length}` })
  const steers = inboxLines(writes)
  expect(steers.map(marked)).toEqual([false, false, true, false])
  // The message itself follows the marker unchanged.
  expect(String(steers[2]).split('\n').slice(1).join('\n')).toBe('tools: write\nnow fix b.ts')
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: stop', tool_use_id: 'i' })
  await pending
})

test('in plan mode no steer gets a marker, its tools: write included', async ($, on) => {
  const clock = mock.clock(on)
  const spawns: Spawn[] = []
  const writes: Write[] = []
  piWorld(on, spawns, writes, 'plan')
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'tools: write\nedit a.ts' })
  const pending = runTurn($)
  await clock.settle()
  expect(isMarked(spawns[0]?.input)).toBe(false)
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'tools: write\nfix it', tool_use_id: 's' })
  expect(inboxLines(writes).map(marked)).toEqual([false])
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: tools: write\nfix it now', tool_use_id: 'i' })
  await pending
  expect(isMarked(spawns[1]?.input)).toBe(false)
})

// The run an interrupt starts is its messages' own: [first message, steers, interrupt, marked restart].
const INTERRUPTS: [string, string[], string, boolean][] = [
  ['tools: write\nedit', [], 'interrupt: review', false],
  ['tools: write\nedit', [], 'interrupt: tools: read\nreview', false],
  ['look', [], 'interrupt: tools: write\nedit', true],
  ['look', [], 'interrupt: model: other\nbrief: /missing.md\ntools: write\nedit', true],
  ['tools: write\nedit', ['tools: write\nand b'], 'interrupt: tools: write\nand c', true],
  ['tools: write\nedit', ['only look at b'], 'interrupt: tools: write\nand c', false],
]
for (const [first, steers, interrupt, restartMarked] of INTERRUPTS)
  test(`after ${JSON.stringify(first)}, steers ${JSON.stringify(steers)} and ${JSON.stringify(interrupt)}, the restart is ${restartMarked ? 'marked' : 'read-only'}`, async ($, on) => {
    const clock = mock.clock(on)
    const spawns: Spawn[] = []
    const writes: Write[] = []
    const store = piWorld(on, spawns, writes)
    await $.turn.start({ turnId: 't1', agentId: 'a1', text: first })
    const pending = runTurn($)
    await clock.settle()
    for (const [i, message] of [...steers, interrupt].entries())
      await $.tool.call({ tool: 'SendMessage', to: 'a1', message, tool_use_id: `m${i}` })
    const { result } = await pending
    expect(spawns).toHaveLength(2)
    expect(isMarked(spawns[1]?.input)).toBe(restartMarked)
    expect(spawns[1]?.input).toContain(interrupt.slice('interrupt: '.length))
    expect(store.record('a1')?.choice?.model).toBeUndefined()
    expect(result.answer).toContain('done')
  })

// Several messages delivered as one turn: each one's own tools line, the strictest of them.
const envelope = (id: string, text: string) => `<teammate-message teammate_id="${id}">\n${text}\n</teammate-message>`
const BATCHES: [string, boolean][] = [
  [envelope('a', 'tools: write\none'), true],
  [`${envelope('a', 'tools: write\none')}\n${envelope('b', 'tools: read\ntwo')}`, false],
  [`${envelope('a', 'tools: write\none')}\n${envelope('b', 'two')}`, false],
  [`${envelope('a', 'tools: write\none')}\n${envelope('b', 'tools: write\ntwo')}`, true],
]
for (const [text, wanted] of BATCHES)
  test(`${text.split('teammate-message teammate_id').length - 1} delivered message(s) run ${wanted ? 'marked' : 'read-only'}: ${JSON.stringify(text.replace(/<[^>]+>\n?/g, '|'))}`, async ($, on) => {
    const spawns: Spawn[] = []
    piWorld(on, spawns, [])
    // The first run answers at once here: no interrupt comes.
    spawns.push({ argv: [], input: undefined })
    await $.turn.start({ turnId: 't1', agentId: 'a1', text })
    await run($, { ...STEP })
    expect(isMarked(spawns[1]?.input)).toBe(wanted)
  })

test('pi rejects folder and writable headers on live steers before writing a marker', async ($, on) => {
  const clock = mock.clock(on)
  const writes: Write[] = []
  piWorld(on, [], writes)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  const pending = runTurn($)
  await clock.settle()
  for (const message of [
    'tools: write\npi-folder: /work/other\ngo',
    'writable: /work/other\ngo',
    'interrupt: pi-folder: relative\ngo',
    'interrupt: writable: relative\ngo',
  ]) {
    const reply = await $.tool.call({ tool: 'SendMessage', to: 'a1', message, tool_use_id: 's' })
    expect(reply.result).toMatchObject({ success: false })
  }
  expect(inboxLines(writes)).toEqual([])
  await $.tool.call({ tool: 'SendMessage', to: 'a1', message: 'interrupt: stop', tool_use_id: 'i' })
  await pending
})
