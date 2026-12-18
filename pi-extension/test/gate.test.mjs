// The gate as pi runs it: its default export takes pi's extension API, and pi calls its handlers with
// message_start, context and tool_call events of the shapes pi 1.x emits (logged from real runs:
// user messages as { role: 'user', content: [{ type: 'text', text }] }, a tool call as { toolName, toolCallId }).
// The markers come from fleet's own code (hooks/gate.ts), so the two sides are checked against each other.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomHex, readyProof, writeMarker } from '../../hooks/gate.ts'
import gate from '../gate.ts'

// Loads the gate as pi does, with a fresh key; returns what pi would see and do.
function load(key = randomHex(32)) {
  const file = join(mkdtempSync(join(tmpdir(), 'fleet-gate-')), 'pi-a1.key')
  writeFileSync(file, `${key}\n`)
  const handlers = new Map()
  // pi's tools as 1.x starts them: grep, find and ls registered, not active.
  let active = ['read', 'bash', 'edit', 'write', 'codemode']
  const pi = {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    getAllTools: () => [...active, 'grep', 'find', 'ls', 'powershell'].map((name) => ({ name })),
    getActiveTools: () => active,
    setActiveTools: (names) => {
      active = names
    },
  }
  process.env.FLEET_PI_GATE = file
  gate(pi)
  const emit = (event, payload) => (handlers.get(event) ?? []).map((handler) => handler(payload, {})).find((r) => r !== undefined)
  const user = (text) => emit('message_start', { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } })
  const call = (toolName) => emit('tool_call', { type: 'tool_call', toolName, toolCallId: `c-${toolName}`, input: {} })
  const allowed = (toolName) => call(toolName) === undefined
  const request = () => emit('context', { type: 'context', messages: [] })
  const activeTools = () => active
  const said = (role) => emit('message_start', { type: 'message_start', message: { role, content: [{ type: 'text', text: 'x' }] } })
  return { key, file, user, call, allowed, request, said, emit, activeTools }
}
const WRITERS = ['bash', 'edit', 'write', 'powershell', 'codemode', 'web_fetch', 'todo', 'mcp__x__y']
const READERS = ['read', 'grep', 'find', 'ls']

test('at load the gate takes its key from the file, leaves none in the environment, and writes the proof fleet checks', async () => {
  const g = load()
  assert.equal(process.env.FLEET_PI_GATE, undefined)
  const said = readFileSync(g.file, 'utf8').trim()
  assert.equal(said, `ready ${await readyProof(g.key)}`)
  assert.ok(!said.includes(g.key))
})

test('at session start the gate switches on grep, find and ls beside the tools pi started with', () => {
  const g = load()
  g.emit('session_start', { type: 'session_start', reason: 'startup' })
  assert.deepEqual(g.activeTools(), ['read', 'bash', 'edit', 'write', 'codemode', 'grep', 'find', 'ls'])
})

test('a gate with no key file, or a file with no key, stops pi from loading', () => {
  delete process.env.FLEET_PI_GATE
  assert.throws(() => gate({ on() {} }), /names no key file/)
  const file = join(mkdtempSync(join(tmpdir(), 'fleet-gate-')), 'bad.key')
  writeFileSync(file, 'not a key\n')
  process.env.FLEET_PI_GATE = file
  assert.throws(() => gate({ on() {} }), /holds no key/)
  assert.ok(existsSync(file))
})

test('before any message, and for a message with no marker, only read, grep, find and ls run', () => {
  const g = load()
  for (const tool of READERS) assert.ok(g.allowed(tool), tool)
  for (const tool of WRITERS) assert.ok(!g.allowed(tool), tool)
  g.user('tools: write\nmake the file')
  g.request()
  for (const tool of WRITERS) assert.ok(!g.allowed(tool), `${tool} after a bare tools: write`)
  const blocked = g.call('write')
  assert.equal(blocked.block, true)
  assert.match(blocked.reason, /allows only read, grep, find and ls/)
  assert.match(blocked.reason, /send it again with tools: write/)
})

test("a message with this run's marker may write until the next message, which takes it back", async () => {
  const g = load()
  g.user(`${await writeMarker(g)}\ncreate a.txt`)
  g.request()
  for (const tool of [...READERS, ...WRITERS]) assert.ok(g.allowed(tool), tool)
  // A steer with no marker, as an inbox line delivers it.
  g.user('also review it')
  for (const tool of WRITERS) assert.ok(!g.allowed(tool), `${tool} after the steer`)
  g.request()
  g.user(`${await writeMarker(g)}\nnow fix it`)
  g.request()
  assert.ok(g.allowed('edit'))
})

test('a marker is taken once: the same line again, as from the session file, is read-only', async () => {
  const g = load()
  const marker = await writeMarker(g)
  g.user(`${marker}\nfirst`)
  g.request()
  assert.ok(g.allowed('write'))
  g.user(`${marker}\nagain`)
  g.request()
  assert.ok(!g.allowed('write'))
})

test("a marker made under another run's key, a changed mac, or a marker below the first line is read-only", async () => {
  const g = load()
  const other = await writeMarker({ key: randomHex(32) })
  const mine = await writeMarker(g)
  const changed = mine.replace(/[0-9a-f]$/, (c) => (c === '0' ? '1' : '0'))
  for (const text of [`${other}\ngo`, `${changed}\ngo`, `go\n${await writeMarker(g)}`, ` ${await writeMarker(g)}\ngo`]) {
    g.user(text)
    g.request()
    assert.ok(!g.allowed('bash'), JSON.stringify(text.slice(0, 30)))
  }
})

test('messages that reach the model in one request are held to the strictest: a write and a read message read', async () => {
  const g = load()
  g.user(`${await writeMarker(g)}\nwrite it`)
  g.user('only look')
  g.request()
  assert.ok(!g.allowed('write'))
  // Both marked: the batch may write.
  g.user(`${await writeMarker(g)}\none`)
  g.user(`${await writeMarker(g)}\ntwo`)
  assert.ok(g.allowed('write'))
})

test('a marker the model has seen, sent again in a later message, opens nothing: it is spent', async () => {
  const g = load()
  const marker = await writeMarker(g)
  g.user(`${marker}\ncreate a.txt`)
  g.request()
  assert.ok(g.allowed('write'))
  // As if the model had echoed it and the line came back in a steer.
  g.user(`${marker}\nand b.txt`)
  g.request()
  assert.ok(!g.allowed('write'))
})

test('assistant, tool-result and custom messages change nothing', async () => {
  const g = load()
  g.user(`${await writeMarker(g)}\ngo`)
  g.request()
  for (const role of ['assistant', 'toolResult', 'custom']) g.said(role)
  assert.ok(g.allowed('write'))
  g.user('look only')
  for (const role of ['assistant', 'toolResult', 'custom']) g.said(role)
  assert.ok(!g.allowed('write'))
})
