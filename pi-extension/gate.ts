import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

// fleet's gate on pi's tools, loaded into every pi run fleet starts (hooks/gate.ts has fleet's side). fleet
// runs pi with its built-in tools alone (--tools, --no-mcp: hooks/adapters/pi.ts); this lets one other than
// read, grep, find and ls run only while the newest message to the worker opened with a write marker that
// fleet made under this run's key.
//
// Built-in tools alone, because a check before a call is not enough: pi checks a model answer's calls one
// by one (tool_call), then runs them together, so a call can pass and wait for its siblings while a
// read-only message arrives. The gate registers its own bash, edit and write, built by pi's own exported
// factories with pi's own settings, and each checks the permission again as it starts, the moment it would
// act. No other tool may run: a tool the gate did not make (an extension's, MCP's, codemode) cannot be
// checked as it starts. A read, grep, find or ls must be pi's own, and a bash, edit or write the gate's.
//
// The run's start is a handshake, so no task runs before fleet knows the gate is in place:
//   1. fleet writes the run's key to a file only it and the gate know;
//   2. the gate, its handlers registered, reads the key and writes over it a ready proof;
//   3. pi prints its first line; fleet checks the proof and writes a go proof in its place;
//   4. the gate holds the prompt (its input handler waits) until it reads the go proof. Until then every
//      tool call is refused, and with no go in time, or any failure while waiting, the prompt is dropped
//      and nothing runs: pi lets an input handler's error through, so this one never throws.
//
// The marker is fleet's, not the task's: the gate takes it off a message before pi stores it or the model
// sees it (the prompt through input, a steer before it is queued), and off any user message in a model
// request, so neither the model, the session file nor the provider ever has it.
//
// Messages to a running worker come through this extension too: it reads $PI_INBOX, and a message takes
// effect the moment it is read here, before pi queues it. A message without a valid marker turns writing
// off at once, for every tool call that has not passed this gate yet, including ones the model planned
// before it could see the message; a call that already passed (it runs, or runs beside its siblings from
// the same answer) is checked again as it starts; one already running is not stopped. Messages that arrive between two model requests share the strictest of
// their permissions. A handler that throws blocks the call (pi's own rule); a gate that cannot load stops pi.

const READ_ONLY = new Set(['read', 'grep', 'find', 'ls'])
// The tools that change files or run commands, as pi builds them, wrapped by the gate.
const WRITERS = new Set(['bash', 'edit', 'write'])
// Every tool a fleet run may use, as fleet asks pi for them (hooks/gate.ts BUILT_IN_TOOLS).
export const TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
const SELF = resolve(fileURLToPath(import.meta.url))
const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
const MARKER = /^fleet-gate: write ([0-9a-f]{32}) ([0-9a-f]{64})$/
// A marker line at the head of a message, as fleet writes it, for taking off.
const MARKER_LINE = /^fleet-gate: write [0-9a-f]{32} [0-9a-f]{64}(?:\r?\n|$)/
const BLOCKED =
  'fleet blocked this tool: the message you are working on allows only read, grep, find and ls. ' +
  'Do not retry it or work around it. Say in your answer what you would have changed or run, so the person can send it again with tools: write.'
const WAITING = 'fleet blocked this tool: fleet has not yet confirmed that its gate is in place for this run.'
const NOT_BUILT_IN =
  'fleet blocked this tool: under fleet pi has only its built-in read, bash, edit, write, grep, find and ls. ' +
  'Do the work with those, or say in your answer what this tool would have done.'
// How often the gate looks for fleet's go and the inbox.
const POLL_MS = 50

const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// A message's text without fleet's marker line, or undefined when it has none.
const unmarked = (text: string): string | undefined => (MARKER_LINE.test(text) ? text.replace(MARKER_LINE, '') : undefined)

// A user message as the model may see it: its first text without the marker line.
function withoutMarker(message: unknown): unknown {
  const m = message as { role?: unknown; content?: unknown }
  if (m?.role !== 'user') return message
  if (typeof m.content === 'string') {
    const text = unmarked(m.content)
    return text === undefined ? message : { ...m, content: text }
  }
  if (!Array.isArray(m.content)) return message
  const at = m.content.findIndex((part) => (part as { type?: unknown })?.type === 'text')
  const part = m.content[at] as { text?: unknown } | undefined
  const text = typeof part?.text === 'string' ? unmarked(part.text) : undefined
  if (text === undefined) return message
  const content = [...m.content]
  content[at] = { ...part, text }
  return { ...m, content }
}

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
  // tool runs would inherit.
  const file = process.env.FLEET_PI_GATE
  delete process.env.FLEET_PI_GATE
  const inbox = process.env.PI_INBOX
  delete process.env.PI_INBOX
  if (!file) throw new Error('fleet gate: FLEET_PI_GATE names no key file, so pi cannot run under fleet')
  const keyHex = readFileSync(file, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('fleet gate: the key file holds no key')
  const key = Buffer.from(keyHex, 'hex')
  const goProof = `go ${hmac(key, 'go').toString('hex')}`
  // How long the prompt waits for fleet's go before it is dropped: a minute, or less where a test says so.
  const asked = Number(process.env.FLEET_PI_GATE_WAIT_MS)
  const goWaitMs = asked > 0 && asked < 60_000 ? asked : 60_000

  // Each nonce opens one message, once.
  const used = new Set<string>()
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

  let go = false
  let write = false
  // A message judged since the last model request: the next one is held to the strictest with it.
  let fresh = true
  const judge = (allows: boolean) => {
    write = fresh ? allows : write && allows
    fresh = false
  }
  // Texts this extension handed pi from the inbox, already judged on arrival: their user messages, when pi
  // starts them, change nothing. Any other user message (the prompt) is judged when it starts.
  const delivered: string[] = []
  // Prompts whose marker the input handler checked and took off, with what it found: judged when they start.
  const unmarkedPrompts: { text: string; allows: boolean }[] = []

  // The writers, as pi would build them for this folder with its settings (its shell and command prefix),
  // made at the first call, when pi's settings can be read.
  // pi's own options for them: the bash settings it passes its built-in bash (agent-session's runtime).
  const make = (name: string, cwd: string, settings?: SettingsManager): ToolDefinition =>
    (name === 'bash'
      ? createBashToolDefinition(cwd, settings && { commandPrefix: settings.getShellCommandPrefix(), shellPath: settings.getShellPath() })
      : name === 'edit'
        ? createEditToolDefinition(cwd)
        : createWriteToolDefinition(cwd)) as ToolDefinition
  const built = new Map<string, ToolDefinition>()
  const real = (name: string, cwd: string): ToolDefinition => {
    const key = `${name}\0${cwd}`
    const made = built.get(key) ?? make(name, cwd, SettingsManager.inMemory(pi.getSettings()))
    built.set(key, made)
    return made
  }
  // Registered in place of pi's own: the same name, schema and text, and a check as the call starts. A
  // template for the folder pi started in gives the model what pi's own would; pi's settings cannot be read
  // while extensions load, and the text does not depend on them.
  for (const name of WRITERS) {
    const template = make(name, process.cwd())
    pi.registerTool({
      ...template,
      async execute(id, params, signal, update, ctx) {
        // Checked again here, as the call starts: a read-only message may have come since it passed tool_call.
        if (!go || !write) throw new Error(go ? BLOCKED : WAITING)
        return real(name, ctx.cwd).execute(id, params, signal, update, ctx)
      },
    } as ToolDefinition)
  }
  // Whether the tool a call names is one the gate allows at all: pi's own reader, or the gate's writer.
  const trusted = (name: string): boolean => {
    if (!READ_ONLY.has(name) && !WRITERS.has(name)) return false
    const tool = pi.getAllTools().find((info) => info.name === name)
    const path = tool?.sourceInfo?.path ?? ''
    return READ_ONLY.has(name) ? path === `builtin:${name}` : samePath(path, SELF)
  }

  pi.on('tool_call', (event) => {
    if (!go) return { block: true, reason: WAITING }
    if (!trusted(event.toolName)) return { block: true, reason: NOT_BUILT_IN }
    if (READ_ONLY.has(event.toolName) || write) return
    return { block: true, reason: BLOCKED }
  })
  pi.on('message_start', (event) => {
    if ((event.message as { role?: unknown })?.role !== 'user') return
    const text = textOf(event.message)
    const at = delivered.indexOf(text)
    if (at >= 0) {
      delivered.splice(at, 1)
      return
    }
    const prompt = unmarkedPrompts.findIndex((entry) => entry.text === text)
    if (prompt >= 0) {
      judge(unmarkedPrompts[prompt]?.allows === true)
      unmarkedPrompts.splice(prompt, 1)
      return
    }
    judge(authorized(text))
  })
  // Each model request: what came before it is judged, and the model never sees a marker, a session's older
  // messages included.
  pi.on('context', (event) => {
    fresh = true
    const messages = event.messages.map(withoutMarker)
    return messages.some((message, i) => message !== event.messages[i]) ? { messages: messages as typeof event.messages } : undefined
  })
  // Whether fleet's go proof is in the key file: a file that is gone, unreadable or holds anything else is no go.
  const sawGo = (): boolean => {
    try {
      return existsSync(file) && readFileSync(file, 'utf8').trim() === goProof
    } catch {
      return false
    }
  }
  const dropped = (why: string) => {
    try {
      process.stderr.write(`fleet gate: the task did not start: ${why}\n`)
    } catch {}
    return { action: 'handled' as const }
  }
  // The prompt waits here for fleet's go: nothing reaches the model before it. Any failure is no go.
  pi.on('input', async (event) => {
    try {
      const deadline = Date.now() + goWaitMs
      while (!go && Date.now() < deadline) {
        go = sawGo()
        if (!go) await sleep(POLL_MS)
      }
      if (!go) return dropped(`fleet's go did not come within ${Math.round(goWaitMs / 1000)} seconds`)
      // The prompt's marker, checked here and taken off before pi stores the prompt or sends it.
      const text = unmarked(event.text)
      if (text === undefined) return undefined
      unmarkedPrompts.push({ text, allows: authorized(event.text) })
      return { action: 'transform' as const, text }
    } catch (error) {
      go = false
      return dropped(`the gate failed while it waited for fleet's go (${error instanceof Error ? error.message : String(error)})`)
    }
  })

  // pi's defaults leave grep, find and ls off: a read-only message would have read alone. Switched on before
  // the run's first request, which takes the tools active then. The inbox is read from here on.
  let timer: ReturnType<typeof setInterval> | undefined
  let context: ExtensionContext | undefined
  let offset = 0
  const readInbox = () => {
    if (!inbox || !go || !existsSync(inbox)) return
    const text = readFileSync(inbox, 'utf8')
    if (text.length <= offset) return
    const added = text.slice(offset)
    const end = added.lastIndexOf('\n')
    if (end < 0) return
    offset += end + 1
    for (const line of added.slice(0, end).split('\n')) {
      if (!line.trim()) continue
      const value: unknown = JSON.parse(line)
      if (typeof value === 'string') {
        // Judged now, before pi queues it: from here on no tool call that has not passed may write unless it
        // allows. Queued without its marker.
        judge(authorized(value))
        const text = unmarked(value) ?? value
        delivered.push(text)
        void pi.sendUserMessage(text, { deliverAs: 'steer' })
      } else context?.abort()
    }
  }
  pi.on('session_start', (_event, ctx) => {
    context = ctx
    const known = new Set(pi.getAllTools().map((tool) => tool.name))
    const wanted = [...READ_ONLY].filter((name) => known.has(name))
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...wanted])])
    // Not what keeps pi running: it ends when its run does.
    if (inbox && !timer) timer = setInterval(readInbox, POLL_MS)
    timer?.unref?.()
  })
  pi.on('session_shutdown', () => {
    if (timer) clearInterval(timer)
    timer = undefined
  })

  // Last, with every handler in place: the proof that this run's gate is loaded, written over the key.
  writeFileSync(file, `ready ${hmac(key, 'ready').toString('hex')}\n`)
}
