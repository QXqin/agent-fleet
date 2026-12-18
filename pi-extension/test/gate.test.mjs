// The gate as pi runs it: its default export takes pi's extension API, and pi calls its handlers with
// events of the shapes pi 1.x emits (logged from real runs: a user message as { role: 'user', content:
// [{ type: 'text', text }] }, a tool call as { toolName, toolCallId }). The markers and proofs come from
// fleet's own code (hooks/gate.ts), so the two sides are checked against each other. The gate in a real pi
// run, with a real model loop, is in gate-pi.test.mjs.
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { goProof, randomHex, readyProof, writeMarker } from '../../hooks/gate.ts'

// pi's package is a stub here: the gate builds its bash, edit and write with pi's factories.
register('./fixtures/pi-stub-hooks.mjs', import.meta.url)
const { default: gate } = await import('../gate.ts')
const stub = await import('./fixtures/pi-stub.mjs')

// The gate's own file, as pi names an -e extension's tools' source.
const GATE_PATH = fileURLToPath(new URL('../gate.ts', import.meta.url))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Loads the gate as pi does, with a fresh key and inbox; returns what pi would see and do.
function load({ key = randomHex(32), on, settings = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-gate-'))
  const file = join(dir, 'pi-a1.key')
  const inbox = join(dir, 'inbox.jsonl')
  writeFileSync(file, `${key}\n`)
  writeFileSync(inbox, '')
  const handlers = new Map()
  const sent = []
  let aborted = 0
  // pi's tools as 1.x starts them: grep, find and ls registered, not active.
  let active = ['read', 'bash', 'edit', 'write', 'codemode']
  // Where each tool comes from, as pi's getAllTools says: pi's own, the gate's, or another extension's.
  const registered = new Map()
  const sourceOf = (name) =>
    registered.has(name)
      ? GATE_PATH
      : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'].includes(name)
        ? `builtin:${name}`
        : '/home/u/.pi/agent/extensions/other.ts'
  const pi = {
    on: (event, handler) => {
      on?.(event, file)
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    registerTool: (tool) => registered.set(tool.name, tool),
    getSettings: () => settings,
    getAllTools: () =>
      [...new Set([...active, 'grep', 'find', 'ls', 'powershell', 'Write', 'READ', 'web_fetch', 'todo', 'mcp__x__y'])].map((name) => ({
        name,
        sourceInfo: { path: sourceOf(name) },
      })),
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names
    },
    sendUserMessage: (text, options) => sent.push({ text, options }),
  }
  process.env.FLEET_PI_GATE = file
  process.env.PI_INBOX = inbox
  gate(pi)
  const emit = (event, payload) =>
    Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, { abort: () => (aborted += 1) }))).then((results) =>
      results.find((r) => r !== undefined),
    )
  const emitNow = (event, payload) =>
    (handlers.get(event) ?? []).map((handler) => handler(payload, { abort: () => (aborted += 1) })).find((r) => r !== undefined)
  const user = (text) => emitNow('message_start', { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } })
  const call = (toolName) => emitNow('tool_call', { type: 'tool_call', toolName, toolCallId: `c-${toolName}`, input: {} })
  const allowed = (toolName) => call(toolName) === undefined
  const request = () => emitNow('context', { type: 'context', messages: [] })
  const said = (role) => emitNow('message_start', { type: 'message_start', message: { role, content: [{ type: 'text', text: 'x' }] } })
  const goAhead = async () => writeFileSync(file, `${await goProof(key)}\n`)
  // As fleet starts a run: the go, then the prompt through input, which the gate lets through.
  const start = async () => {
    emitNow('session_start', { type: 'session_start', reason: 'startup' })
    await goAhead()
    assert.equal(await emit('input', { type: 'input', text: 'x', source: 'interactive' }), undefined)
  }
  const steer = async (value) => {
    appendFileSync(inbox, `${JSON.stringify(value)}\n`)
    await sleep(200)
  }
  return {
    key,
    file,
    inbox,
    emit,
    user,
    call,
    allowed,
    request,
    said,
    goAhead,
    start,
    steer,
    sent,
    aborted: () => aborted,
    registered,
    active: () => active,
  }
}
// The writers fleet allows, as the gate wraps them, and every other tool, which no message opens.
const OPENED = ['bash', 'edit', 'write']
const NEVER = ['powershell', 'codemode', 'web_fetch', 'todo', 'mcp__x__y', 'Write', 'READ']
const WRITERS = [...OPENED, ...NEVER]
const READERS = ['read', 'grep', 'find', 'ls']

test('the handshake: key file from fleet, ready proof once every handler is in place, go from fleet before the task', async () => {
  const key = randomHex(32)
  let readyAtRegistration = false
  const g = load({
    key,
    on: (_event, file) => {
      readyAtRegistration ||= readFileSync(file, 'utf8').startsWith('ready')
    },
  })
  assert.equal(readyAtRegistration, false, 'the proof was written before a handler was registered')
  assert.equal(process.env.FLEET_PI_GATE, undefined)
  assert.equal(process.env.PI_INBOX, undefined)
  assert.equal(readFileSync(g.file, 'utf8').trim(), `ready ${await readyProof(key)}`)
  // Before the go: every tool is refused, and the prompt waits.
  for (const tool of [...READERS, ...WRITERS]) assert.match(g.call(tool)?.reason ?? '', /has not yet confirmed/)
  let started = false
  const input = g.emit('input', { type: 'input', text: 'go', source: 'interactive' }).then((r) => {
    started = true
    return r
  })
  await sleep(200)
  assert.equal(started, false, 'the prompt went on before the go')
  await g.goAhead()
  assert.equal(await input, undefined)
  assert.ok(g.allowed('read'))
})

test('with no go in time the prompt is dropped and no tool runs', async () => {
  process.env.FLEET_PI_GATE_WAIT_MS = '300'
  let g
  try {
    g = load()
  } finally {
    delete process.env.FLEET_PI_GATE_WAIT_MS
  }
  // A go that is not this run's.
  writeFileSync(g.file, `${await goProof(randomHex(32))}\n`)
  let timer
  const result = await Promise.race([
    g.emit('input', { type: 'input', text: 'go', source: 'interactive' }),
    new Promise((resolve) => (timer = setTimeout(resolve, 10_000, 'hung'))),
  ])
  clearTimeout(timer)
  assert.deepEqual(result, { action: 'handled' })
  assert.match(g.call('read')?.reason ?? '', /has not yet confirmed/)
})

test('a gate with no key file, or a file with no key, stops pi from loading and writes no proof', () => {
  delete process.env.FLEET_PI_GATE
  assert.throws(() => gate({ on() {} }), /names no key file/)
  const file = join(mkdtempSync(join(tmpdir(), 'fleet-gate-')), 'bad.key')
  writeFileSync(file, 'not a key\n')
  process.env.FLEET_PI_GATE = file
  assert.throws(() => gate({ on() {} }), /holds no key/)
  assert.equal(readFileSync(file, 'utf8'), 'not a key\n')
})

test('at session start the gate switches on grep, find and ls beside the tools pi started with', async () => {
  const g = load()
  await g.start()
  assert.deepEqual(g.active(), ['read', 'bash', 'edit', 'write', 'codemode', 'grep', 'find', 'ls'])
})

test('a prompt with no marker, or a bare tools: write, may only read; tool names are exact', async () => {
  const g = load()
  await g.start()
  g.user('tools: write\nmake the file')
  g.request()
  for (const tool of READERS) assert.ok(g.allowed(tool), tool)
  for (const tool of WRITERS) assert.ok(!g.allowed(tool), tool)
  const blocked = g.call('write')
  assert.equal(blocked.block, true)
  assert.match(blocked.reason, /allows only read, grep, find and ls/)
})

test("a prompt with this run's marker may write; a marker is spent once, and another run's or a changed one opens nothing", async () => {
  const g = load()
  await g.start()
  const marker = await writeMarker(g)
  g.user(`${marker}\ncreate a.txt`)
  g.request()
  for (const tool of [...READERS, ...OPENED]) assert.ok(g.allowed(tool), tool)
  for (const tool of NEVER) assert.match(g.call(tool)?.reason ?? '', /only its built-in/, tool)
  const changed = (await writeMarker(g)).replace(/[0-9a-f]$/, (c) => (c === '0' ? '1' : '0'))
  for (const text of [
    `${marker}\nagain`,
    `${await writeMarker({ key: randomHex(32) })}\ngo`,
    `${changed}\ngo`,
    `go\n${await writeMarker(g)}`,
  ]) {
    g.user(text)
    g.request()
    assert.ok(!g.allowed('bash'), JSON.stringify(text.slice(0, 30)))
  }
})

test('a read-only message read from the inbox turns writing off at once, before pi starts it as a user message', async () => {
  const g = load()
  await g.start()
  g.user(`${await writeMarker(g)}\nedit a.txt and b.txt`)
  g.request()
  assert.ok(g.allowed('edit'))
  // The model is mid-answer: the steer arrives, and pi has only queued it.
  await g.steer('only look at it')
  assert.deepEqual(g.sent, [{ text: 'only look at it', options: { deliverAs: 'steer' } }])
  for (const tool of WRITERS) assert.ok(!g.allowed(tool), `${tool} after the steer arrived`)
  assert.ok(g.allowed('read'))
  // pi starts it later: judged already, it changes nothing.
  g.request()
  g.user('only look at it')
  assert.ok(!g.allowed('edit'))
})

test('a marked steer may write from its arrival; two that arrive together are held to the strictest', async () => {
  const g = load()
  await g.start()
  g.user('look first')
  g.request()
  await g.steer(`${await writeMarker(g)}\nnow fix it`)
  assert.ok(g.allowed('write'))
  g.request()
  await g.steer(`${await writeMarker(g)}\none`)
  await g.steer('two, read only')
  assert.ok(!g.allowed('write'))
  g.request()
  await g.steer('three')
  await g.steer(`${await writeMarker(g)}\nfour`)
  assert.ok(!g.allowed('write'), 'a write after a read in one batch stays read-only')
})

test('an interrupt line aborts the step', async () => {
  const g = load()
  await g.start()
  await g.steer({ interrupt: 'stop' })
  assert.equal(g.aborted(), 1)
})

test('assistant, tool-result and custom messages change nothing', async () => {
  const g = load()
  await g.start()
  g.user(`${await writeMarker(g)}\ngo`)
  g.request()
  for (const role of ['assistant', 'toolResult', 'custom']) g.said(role)
  assert.ok(g.allowed('write'))
  g.user('look only')
  for (const role of ['assistant', 'toolResult', 'custom']) g.said(role)
  assert.ok(!g.allowed('write'))
})

test('the prompt reaches pi without its marker: checked by the input handler, judged when it starts', async () => {
  const g = load()
  await g.start()
  const marker = await writeMarker(g)
  assert.deepEqual(await g.emit('input', { type: 'input', text: `${marker}\ncreate a.txt`, source: 'interactive' }), {
    action: 'transform',
    text: 'create a.txt',
  })
  g.user('create a.txt')
  g.request()
  assert.ok(g.allowed('write'))
  // A marker that is not this run's is taken off too, and opens nothing.
  const forged = await writeMarker({ key: randomHex(32) })
  assert.deepEqual(await g.emit('input', { type: 'input', text: `${forged}\nmore`, source: 'interactive' }), {
    action: 'transform',
    text: 'more',
  })
  g.user('more')
  g.request()
  assert.ok(!g.allowed('write'))
  // A prompt with no marker, and the gate's own steers, pass as they are.
  assert.equal(await g.emit('input', { type: 'input', text: 'fleet-gate: write is how fleet marks it', source: 'extension' }), undefined)
})

test('a steer is queued without its marker, and a model request never carries one', async () => {
  const g = load()
  await g.start()
  g.user('look first')
  g.request()
  await g.steer(`${await writeMarker(g)}\nnow fix it`)
  assert.deepEqual(g.sent, [{ text: 'now fix it', options: { deliverAs: 'steer' } }])
  g.user('now fix it')
  assert.ok(g.allowed('write'), 'the steer still opened writing')
  // An older session's messages, which still carry markers, are cleaned in each request; nothing else changes.
  const marker = await writeMarker(g)
  const messages = [
    { role: 'user', content: [{ type: 'text', text: `${marker}\nold task` }] },
    { role: 'user', content: `${marker}\nolder task` },
    { role: 'assistant', content: [{ type: 'text', text: `${marker}\nquoted` }] },
    { role: 'user', content: [{ type: 'text', text: `about the line ${marker}` }] },
  ]
  const result = await g.emit('context', { type: 'context', messages })
  assert.deepEqual(result.messages, [
    { role: 'user', content: [{ type: 'text', text: 'old task' }] },
    { role: 'user', content: 'older task' },
    messages[2],
    messages[3],
  ])
  assert.equal(await g.emit('context', { type: 'context', messages: [{ role: 'user', content: 'plain' }] }), undefined)
})

test('a failure while the prompt waits for the go is no go: the prompt is dropped and every tool stays refused', async () => {
  process.env.FLEET_PI_GATE_WAIT_MS = '300'
  let g
  try {
    g = load()
  } finally {
    delete process.env.FLEET_PI_GATE_WAIT_MS
  }
  // The key file turns into something that cannot be read as a file.
  rmSync(g.file)
  mkdirSync(g.file)
  const said = []
  const write = process.stderr.write
  process.stderr.write = (text) => said.push(String(text)) > 0
  let result
  try {
    result = await g.emit('input', { type: 'input', text: 'go', source: 'interactive' })
  } finally {
    process.stderr.write = write
  }
  assert.deepEqual(result, { action: 'handled' })
  assert.match(said.join(''), /fleet gate: the task did not start/)
  for (const tool of [...READERS, ...WRITERS]) assert.match(g.call(tool)?.reason ?? '', /has not yet confirmed/)
})

test("the gate's bash, edit and write are pi's own, made with pi's settings, and check the permission again as they start", async () => {
  const g = load({ settings: { shellPath: '/bin/zsh', shellCommandPrefix: 'set -e' } })
  assert.deepEqual([...g.registered.keys()], ['bash', 'edit', 'write'])
  assert.equal(g.registered.get('bash').description, "pi's bash")
  await g.start()
  g.user(`${await writeMarker(g)}\nwrite it`)
  g.request()
  stub.ran.length = 0
  const ctx = { cwd: '/work/project' }
  // Allowed as it starts: pi's own tool runs, for the run's folder, with pi's bash settings.
  assert.ok(g.allowed('bash'))
  await g.registered.get('bash').execute('c1', { command: 'ls' }, undefined, undefined, ctx)
  assert.deepEqual(stub.ran.at(-1), {
    name: 'bash',
    cwd: '/work/project',
    options: { commandPrefix: 'set -e', shellPath: '/bin/zsh' },
    id: 'c1',
    params: { command: 'ls' },
  })
  // Passed tool_call, then a read-only message arrived before it started: it does not run.
  assert.ok(g.allowed('write'))
  await g.steer('read only now')
  await assert.rejects(
    g.registered.get('write').execute('c2', { path: 'a.txt', content: 'x' }, undefined, undefined, ctx),
    /allows only read/,
  )
  assert.ok(!stub.ran.some((call) => call.id === 'c2'), 'the write ran after the read-only message')
})

test('a tool fleet does not offer, or a built-in name another extension took, is refused whatever the message allows', async () => {
  const g = load()
  await g.start()
  g.user(`${await writeMarker(g)}\nwrite it`)
  g.request()
  // Another extension registered after the gate and took write's name: pi would run its tool, not the gate's.
  g.registered.delete('write')
  assert.match(g.call('write')?.reason ?? '', /only its built-in/)
  assert.ok(g.allowed('edit'))
  for (const tool of NEVER) assert.match(g.call(tool)?.reason ?? '', /only its built-in/, tool)
})

test('the gate allows the tools fleet asks pi for, no more', async () => {
  const { TOOLS } = await import('../gate.ts')
  const { BUILT_IN_TOOLS } = await import('../../hooks/gate.ts')
  assert.deepEqual(TOOLS, BUILT_IN_TOOLS)
})
