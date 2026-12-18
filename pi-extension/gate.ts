import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

// fleet's gate on pi's tools, loaded into every pi run fleet starts (hooks/gate.ts has fleet's side).
// pi starts with all its tools; this lets a tool other than read, grep, find and ls run only while the
// newest user message (the prompt, a steer or a follow-up) opens with a write marker that fleet made under
// this run's key. Anything it cannot read as such a marker, and every message before the first,
// is read-only; so is a batch of messages that reach the model in one request unless each has a marker.
// A handler that throws blocks the call (pi's own rule), and a gate that cannot load stops pi.

const READ_ONLY = new Set(['read', 'grep', 'find', 'ls'])
const MARKER = /^fleet-gate: write ([0-9a-f]{32}) ([0-9a-f]{64})$/
const BLOCKED =
  'fleet blocked this tool: the message you are working on allows only read, grep, find and ls. ' +
  'Do not retry it or work around it. Say in your answer what you would have changed or run, so the person can send it again with tools: write.'

const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest()

const textOf = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => (part as { type?: unknown })?.type === 'text')
    .map((part) => String((part as { text?: unknown }).text ?? ''))
    .join('\n')
}

export default function gate(pi: ExtensionAPI) {
  // The key, from the file fleet made for this run. Not left in the environment, which every command a
  // tool runs would inherit; the file then holds the ready proof fleet checks before the model runs.
  const file = process.env.FLEET_PI_GATE
  delete process.env.FLEET_PI_GATE
  if (!file) throw new Error('fleet gate: FLEET_PI_GATE names no key file, so pi cannot run under fleet')
  const keyHex = readFileSync(file, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('fleet gate: the key file holds no key')
  const key = Buffer.from(keyHex, 'hex')
  writeFileSync(file, `ready ${hmac(key, 'ready').toString('hex')}\n`)

  // pi's defaults leave grep, find and ls off: a read-only message would have read alone. Switched on before
  // the run's first request, which takes the tools active then.
  pi.on('session_start', () => {
    const known = new Set(pi.getAllTools().map((tool) => tool.name))
    const wanted = [...READ_ONLY].filter((name) => known.has(name))
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...wanted])])
  })

  const used = new Set<string>()
  // Whether a message opens with a valid marker this run has not taken yet; taking it spends it.
  const authorized = (text: string): boolean => {
    const match = MARKER.exec(text.split(/\r?\n/, 1)[0] ?? '')
    if (!match) return false
    const [, nonce = '', mac = ''] = match
    if (used.has(nonce)) return false
    const want = hmac(key, `write:${nonce}`)
    const given = Buffer.from(mac, 'hex')
    if (given.length !== want.length || !timingSafeEqual(given, want)) return false
    used.add(nonce)
    return true
  }

  // Judged on the user message as it starts, whatever way it came: the prompt, a steer, a follow-up. The
  // model sees the marker line; it is spent, and the next run has another key, so it opens nothing again.
  let write = false
  // Messages that reach the model in one request share the strictest of their permissions.
  let fresh = true
  pi.on('message_start', (event) => {
    if ((event.message as { role?: unknown })?.role !== 'user') return
    const allows = authorized(textOf(event.message))
    write = fresh ? allows : write && allows
    fresh = false
  })
  pi.on('context', () => {
    fresh = true
  })
  pi.on('tool_call', (event) => {
    if (READ_ONLY.has(event.toolName) || write) return
    return { block: true, reason: BLOCKED }
  })
}
