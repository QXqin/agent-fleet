// Holds an ACP (Agent Client Protocol) connection open for a Claude Code plugin, whose spawn writes stdin
// once and closes it. Built into relay/relay.mjs (pnpm build:relay), which ships with the SDK inlined.
//
// Usage: node relay.mjs -- <agent command...>, with the prompt on stdin.
// Env:
//   RELAY_INBOX       file of JSON lines the plugin appends: a string steers the running prompt (see
//                     RELAY_STEER) or queues a follow-up, {"interrupt": text} cancels and reprompts
//                     (restart: true hands a permission change back to fleet), {"answer": id, "optionId": id|null} answers a question
//   RELAY_STEER       how a string reaches a running prompt: steering (codex-acp's _session/steering), prompt
//                     (a second session/prompt, which opencode takes at its next step); unset: queued
//   RELAY_SESSION     a session to resume (session/load)
//   RELAY_MODEL       the agent's `model` config option
//   RELAY_AGENT_MODE  the agent's own mode (session/set_mode), such as codex's workspace-write
//   RELAY_CONFIG      a JSON object of other config options to set, such as {"reasoning_effort": "high"}
//   RELAY_POLICY      how permission requests are answered: allow, deny (the default; each denial is printed
//                     as a denied line) or ask (every request goes to the plugin)
//   RELAY_ALLOW_MCP  JSON array of server/tool grants for this prompt only
//   RELAY_ADD_DIRS    a JSON array of absolute folders the session may also write, beside its working folder
//                     (ACP additionalDirectories, on session/new and session/load); an agent that does not
//                     offer them fails the run
// The session's working folder is the relay's own (the plugin starts it there).
// Prints each ACP session update as received, and {"relay": ...} lines for its own events; on Windows, a
// blank line every few seconds.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { matchesMcp } from '../../hooks/acp/mcp.js'
import { mcpCalls, mcpGrants } from './mcp.mjs'
import { holdInJob } from './windows-job.mjs'

type Policy = 'allow' | 'deny' | 'ask'
type Answer = (optionId: string | null) => void

const out = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`)
let agentPid: number | undefined
const WINDOWS = process.platform === 'win32'
// Said to the person after the answer: what fleet could not guarantee about this run.
const notice = (message: string) => {
  out({ relay: 'notice', message })
  process.stderr.write(`acp relay: ${message}\n`)
}
// Set on Windows once this process is in its job: then every process the agent starts ends when this
// one does, however it ends, and nothing is left to do here.
let jobHeld = false
// The agent and everything it started. Elsewhere the agent leads a process group of its own (it is
// spawned detached), and the group gets SIGTERM. On Windows without a job, taskkill /T ends the tree it
// can still find by parent ids, and says so when it cannot.
const endTree = (pid: number | undefined) => {
  if (pid === undefined || jobHeld) return
  if (!WINDOWS) {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
    return
  }
  const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  // 128: no such process, which an agent that already exited is.
  if (r.error || (r.status !== 0 && r.status !== 128)) {
    const said = `${r.stdout ?? ''} ${r.stderr ?? ''}`.replace(/\s+/g, ' ').trim()
    notice(
      `fleet could not end this run's processes (taskkill ${r.error ? r.error.message : `exited ${r.status ?? r.signal}`}${said ? `: ${said}` : ''}); check for ones left running.`,
    )
  }
}
// busy: a prompt of the main loop is running. spokeIdle: the agent wrote an answer while none was.
let busy = false
let spokeIdle = false
const fail = (message: string): never => {
  out({ relay: 'error', message })
  process.stderr.write(`acp relay: ${message}\n`)
  endTree(agentPid)
  process.exit(1)
}
// An agent's JSON-RPC error can say only "Internal error" and carry the cause in its data (codex-acp
// puts Codex's own message there, such as a usage limit and when it resets): both are kept.
const reason = (error: unknown) => {
  const { message, data } = (error ?? {}) as { message?: unknown; data?: unknown }
  const said = String(message ?? error)
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined
  // Only the agent's own words, capped: a whole data record could echo a request, its env or a token.
  const words =
    typeof data === 'string'
      ? data
      : typeof record?.details === 'string'
        ? record.details
        : typeof record?.message === 'string'
          ? record.message
          : ''
  const cause = words.length > 500 ? `${words.slice(0, 500)}…` : words
  return cause && !said.includes(cause) ? `${said}: ${cause}` : said
}

// Claude hands a subagent a screenshot as a path in its prompt (often its own temp folder): an agent that
// takes images gets each existing one as an image block too, the path left in the text.
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}
// The relay runs outside the agent's sandbox, so it reads an image only where the run already works:
// under the working folder, or Claude Code's own temp folder, where its screenshots are (/tmp/claude-<uid>).
// Symlinks are resolved first, and the bytes must be the image the name claims.
const realOrNone = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}
const IMAGE_ROOTS = [process.cwd(), `/tmp/claude-${process.getuid?.() ?? ''}`].flatMap((root) => realOrNone(root) ?? [])
const MAGIC: Record<string, (bytes: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/jpeg': (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
}
// A path starts the text or follows a space, quote or bracket (not the tail of a relative path or of a
// URL), and at most four images go along.
const attached = (text: string): acp.ContentBlock[] => {
  const paths = new Set([...text.matchAll(/(?:^|[\s'"`(<])(\/[^\s'"`<>()]+\.(?:png|jpe?g|gif|webp))\b/gi)].map((m) => m[1] as string))
  const blocks: acp.ContentBlock[] = []
  for (const path of paths) {
    if (blocks.length >= 4) break
    const mimeType = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? '']
    const real = realOrNone(path)
    if (!mimeType || !real || !IMAGE_ROOTS.some((root) => real.startsWith(`${root}/`))) continue
    try {
      if (statSync(real).size > 5 * 1024 * 1024) continue
      const bytes = readFileSync(real)
      if (MAGIC[mimeType]?.(bytes)) blocks.push({ type: 'image', mimeType, data: bytes.toString('base64') })
    } catch {
      // Not readable: the path stays text.
    }
  }
  return blocks
}

// terminal_output_delta: command output in tool call updates, the Zed convention. No client terminal:
// commands stay in the agent's own sandbox. No plan capability: a to-do list comes as a plan update
// either way, and with it codex-acp sends a markdown plan as plan_update, which this client does not
// draw, in place of the message text it otherwise is. Compaction: codex-acp then reports the agent's
// compaction as compaction updates, not a tool call or a line in the answer. Subagents: a harness's own
// subagents come as child sessions (ACP's subagents RFD), not folded into the parent; the relay reads
// the SDK's unstable schema, which has them, still at protocol version 1.
const CAPABILITIES: acp.ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  session: { compaction: {} },
  subagents: {},
  _meta: { terminal_output_delta: true },
}
const dash = process.argv.indexOf('--')
const [bin, ...args] = dash < 0 ? [] : process.argv.slice(dash + 1)
if (bin === undefined) fail('usage: relay.mjs -- <agent command...>')
const policy = (process.env.RELAY_POLICY ?? 'deny') as Policy
if (!['allow', 'deny', 'ask'].includes(policy)) fail(`RELAY_POLICY must be allow, deny or ask, not ${policy}`)
const grants = mcpGrants(process.env.RELAY_ALLOW_MCP) ?? fail('RELAY_ALLOW_MCP must be a JSON array of server/tool grants')
const mcp = mcpCalls()
const cwd = process.cwd()
// RELAY_ADD_DIRS, read when the session opens.
const readAddDirs = (): string[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(process.env.RELAY_ADD_DIRS || '[]')
  } catch {
    return fail('RELAY_ADD_DIRS is not a JSON array')
  }
  if (!Array.isArray(parsed) || !parsed.every((dir) => typeof dir === 'string' && dir.length > 0))
    return fail('RELAY_ADD_DIRS must be a JSON array of folder paths')
  return parsed as string[]
}

const prompt = await new Promise<string>((resolve) => {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => (text += chunk))
  process.stdin.on('end', () => resolve(text))
})

// On Windows the engine stops a run by killing the relay outright, which runs no handler here: the job,
// joined before the agent starts so that the agent and all it starts are in it, ends them with the relay.
if (WINDOWS) {
  const held = await holdInJob()
  if (held.held) {
    jobHeld = true
    // Not shown: the plugin skips it. Tests read it to know the run went the job's way.
    out({ relay: 'job', helper: held.helper })
  } else
    notice(
      `fleet could not hold this run in a Windows job object (${held.why}), so a process the harness starts and leaves running may outlive the run.`,
    )
}

// codex-acp merges inherited writable_roots with ACP additionalDirectories. Strip just those
// roots, including dotted overrides, before the merge. Leave ordinary sessions' environment alone.
if (process.env.FLEET_WORKSPACE && process.env.CODEX_CONFIG) {
  try {
    const config: unknown = JSON.parse(process.env.CODEX_CONFIG, (key, value: unknown) =>
      (key === 'writable_roots' || key.endsWith('.writable_roots')) && Array.isArray(value) ? undefined : value,
    )
    process.env.CODEX_CONFIG = JSON.stringify(config)
  } catch {
    fail('cannot check writable roots in CODEX_CONFIG: invalid JSON')
  }
}

// Its own process group, so a stop also reaches what it started; on Windows, a plain child in the job.
const agent = spawn(bin as string, args, { stdio: ['pipe', 'pipe', 'inherit'], detached: !WINDOWS, windowsHide: true })
agentPid = agent.pid
agent.on('error', (error) => fail(`could not start ${bin}: ${error.message}`))
// Set once a session exists. Cancelling ends the agent's running tool, which a kill does not: opencode
// runs commands in their own process group, so a group kill left a `sleep` running. One stop at a time:
// a second call while the first runs waits for it.
let cancel = async () => {}
let stopping: Promise<never> | undefined
const stop = (code: number): Promise<never> =>
  (stopping ??= (async () => {
    await Promise.race([cancel(), new Promise((resolve) => setTimeout(resolve, 2000))])
    endTree(agent.pid)
    process.exit(code)
  })())
// The process that started the relay is gone once its end of stdout is: on Windows, where no signal
// says so, a blank line every few seconds finds out (the plugin skips blank lines). Elsewhere the
// engine's SIGTERM does.
process.stdout.on('error', () => void stop(1))
if (WINDOWS)
  setInterval(() => {
    try {
      process.stdout.write('\n')
    } catch {
      void stop(1)
    }
  }, 2000).unref()
// The engine stops a run with SIGTERM: the agent must not outlive the relay.
process.on('SIGTERM', () => void stop(0))
process.on('SIGINT', () => void stop(0))
agent.on('exit', (code) => {
  out({ relay: 'agent_exit', code })
  process.exit(code ?? 1)
})

// Ids unique to this run: a late answer to an earlier run's question must never match one here.
const RUN = `${process.pid}-${Date.now().toString(36)}`
const asked = new Map<string, Answer>()
let asks = 0
const choose = (options: readonly acp.PermissionOption[], kind: acp.PermissionOptionKind): acp.RequestPermissionResponse => {
  const option = options.find((o) => o.kind === kind)
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(agent.stdin) as WritableStream<Uint8Array>,
  Readable.toWeb(agent.stdout) as ReadableStream<Uint8Array>,
)
let granting = false
if (grants.length)
  stream.readable = stream.readable.pipeThrough(
    new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(message, controller) {
        if (granting) mcp.observe(message)
        controller.enqueue(message)
      },
    }),
  )
const result = await acp
  .client({ name: 'fleet' })
  .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
    const { toolCall, options } = ctx.params
    const tool = mcp.take(ctx.requestId, ctx.params)
    const name = tool ? `${tool.server}/${tool.tool}` : undefined
    if (granting && tool && matchesMcp(grants, tool.server, tool.tool)) {
      out({ relay: 'approved_mcp', name })
      return choose(options, 'allow_once')
    }
    if (policy === 'allow') return choose(options, 'allow_once')
    const id = `${RUN}-${++asks}`
    const raw = toolCall.rawInput as { command?: unknown } | undefined
    const request = {
      id,
      title: name ?? toolCall.title ?? '',
      kind: toolCall.kind ?? 'other',
      ...(typeof raw?.command === 'string'
        ? { command: raw.command }
        : Array.isArray(raw?.command)
          ? { command: raw.command.join(' ') }
          : {}),
      options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    }
    // With no inbox no answer can come back: deny rather than wait forever, and say so.
    if (policy === 'deny' || !process.env.RELAY_INBOX) {
      out({ relay: 'denied', ...request })
      return choose(options, 'reject_once')
    }
    out({ relay: 'ask', ...request })
    return new Promise<acp.RequestPermissionResponse>((resolve) =>
      asked.set(id, (optionId) =>
        resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } }),
      ),
    )
  })
  .onNotification(acp.methods.client.session.update, (ctx) => {
    if (!busy && ctx.params.update.sessionUpdate === 'agent_message_chunk') spokeIdle = true
    out(ctx.params as unknown as Record<string, unknown>)
  })
  .connectWith(stream, async (ctx) => {
    const init = await ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: CAPABILITIES,
    })
    // Folders the session may also write: only from an agent that says it takes them, else the run fails
    // rather than run without what the task was promised, or with an agent that ignores them.
    const addDirs = readAddDirs()
    const roots = addDirs.length > 0 ? { additionalDirectories: addDirs } : {}
    if (addDirs.length > 0 && !init.agentCapabilities?.sessionCapabilities?.additionalDirectories)
      fail('the agent does not take additional folders (ACP additionalDirectories), so a writable line cannot be honoured')
    const resume = process.env.RELAY_SESSION || undefined
    const opened = resume
      ? await ctx.request(acp.methods.agent.session.load, { sessionId: resume, cwd, mcpServers: [], ...roots }).catch((error: unknown) => {
          const message = reason(error)
          const data = JSON.stringify((error as { data?: unknown })?.data ?? '')
          // Only a session the agent no longer has is lost; anything else (auth, a crash) is a failure.
          if (!/not found/i.test(`${message} ${data}`)) return fail(`could not resume the session: ${message}`)
          out({ relay: 'session_lost', message })
          process.stderr.write(`acp relay: session lost: ${message}\n`)
          return process.exit(1)
        })
      : await ctx.request(acp.methods.agent.session.new, { cwd, mcpServers: [], ...roots })
    const sessionId = resume ?? (opened as acp.NewSessionResponse).sessionId
    // cwd: so a title's paths can be shown relative to it.
    out({ relay: 'session', sessionId, cwd })
    cancel = async () => {
      await ctx.notify(acp.methods.agent.session.cancel, { sessionId })
      // A moment for the agent to abort its tool before the kill.
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    const modeId = process.env.RELAY_AGENT_MODE
    if (modeId)
      await ctx
        .request(acp.methods.agent.session.setMode, { sessionId, modeId })
        .catch((error: unknown) => fail(`the agent refused mode ${modeId}: ${String((error as { message?: unknown })?.message ?? error)}`))
    let configOptions = (opened as { configOptions?: acp.SessionConfigOption[] | null }).configOptions ?? []
    const model = process.env.RELAY_MODEL
    if (model) {
      // A model the agent refuses ends the run: carrying on would answer from its default model.
      const set = await ctx
        .request(acp.methods.agent.session.setConfigOption, { sessionId, configId: 'model', value: model })
        .catch((error: unknown) => fail(`the agent refused model ${model}: ${String((error as { message?: unknown })?.message ?? error)}`))
      configOptions = set.configOptions ?? configOptions
    }
    let extra: Record<string, unknown> = {}
    try {
      extra = JSON.parse(process.env.RELAY_CONFIG || '{}') as Record<string, unknown>
    } catch {
      fail('RELAY_CONFIG is not a JSON object')
    }
    for (const [configId, value] of Object.entries(extra)) {
      if (typeof value !== 'string') fail(`RELAY_CONFIG.${configId} must be a string`)
      const set = await ctx
        .request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value: value as string })
        .catch((error: unknown) =>
          fail(`the agent refused ${configId} ${String(value)}: ${String((error as { message?: unknown })?.message ?? error)}`),
        )
      configOptions = set.configOptions ?? configOptions
    }
    const current = configOptions.find((o) => o.id === 'model')
    if (current && 'currentValue' in current && typeof current.currentValue === 'string')
      out({ relay: 'model', name: current.currentValue })

    const queue = [prompt]
    let interrupt: string | undefined
    let restart = false
    let last: acp.PromptResponse | undefined
    const promptDone = (r: acp.PromptResponse) =>
      // Not in the stable type, but codex-acp and opencode send it.
      out({ relay: 'prompt_done', stopReason: r.stopReason, usage: (r as { usage?: unknown }).usage ?? null })
    // Steers still in flight: the run is not over until each has returned. A steer counts as
    // `steered` only once the agent has taken it, or a requeued one would count twice.
    const steering = new Set<Promise<void>>()
    const images = init.agentCapabilities?.promptCapabilities?.image === true
    const prompted = (text: string): acp.PromptRequest => ({
      sessionId,
      prompt: [{ type: 'text', text }, ...(images ? attached(text) : [])],
    })
    const refused = (text: string, error: unknown) => {
      process.stderr.write(`acp relay: steer refused, queued: ${reason(error)}\n`)
      queue.push(text)
    }
    // RELAY_STEER=steering: the _session/steering extension (codex-acp), which injects into the running turn.
    // One at a time: a later one must not land in a turn an earlier one's fallback cancels.
    let extensionSteers: Promise<void> = Promise.resolve()
    const steerByExtension = (text: string) =>
      (extensionSteers = extensionSteers.then(async () => {
        // The prompt ended, or is being interrupted, while this one waited.
        if (!busy || interrupt !== undefined) return void queue.push(text)
        const r = await ctx
          .request<{ outcome?: string }>('_session/steering', prompted(text))
          .catch((error: unknown) => refused(text, error))
        if (r === undefined) return
        if (r.outcome === 'injected') return void out({ relay: 'steered' })
        // No turn was left to steer, so the agent started one whose end this relay never hears:
        // cancel it and run the message as an ordinary prompt.
        if (r.outcome === 'startedNewTurn') await ctx.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {})
        queue.push(text)
      }))
    // Otherwise a second prompt, which an agent such as opencode takes at its next step and answers when all
    // its work is done.
    const steerByPrompt = async (text: string) => {
      const r = await ctx.request(acp.methods.agent.session.prompt, prompted(text)).catch((error: unknown) => refused(text, error))
      // Cancelled by an interrupt before it was read: reported undelivered.
      if (r === undefined || r.stopReason === 'cancelled') return
      out({ relay: 'steered' })
      // It landed after the prompt ended, so it ran as its own answer.
      if (spokeIdle) {
        last = r
        promptDone(r)
      }
    }
    const steer = (text: string) => {
      const done: Promise<void> = (process.env.RELAY_STEER === 'steering' ? steerByExtension(text) : steerByPrompt(text)).finally(() =>
        steering.delete(done),
      )
      steering.add(done)
    }
    let offset = 0
    const inbox = process.env.RELAY_INBOX
    if (inbox)
      setInterval(() => {
        if (!existsSync(inbox)) return
        const text = readFileSync(inbox, 'utf8')
        const end = text.lastIndexOf('\n')
        if (end < offset) return
        for (const line of text.slice(offset, end).split('\n')) {
          if (!line.trim()) continue
          const value = JSON.parse(line) as unknown
          if (typeof value === 'string') {
            // Not into a turn an interrupt is cancelling.
            if (busy && interrupt === undefined && process.env.RELAY_STEER) steer(value)
            else queue.push(value)
          } else if (typeof value === 'object' && value !== null && 'answer' in value) {
            const { answer, optionId } = value as { answer: string; optionId?: string | null }
            asked.get(answer)?.(optionId ?? null)
            asked.delete(answer)
          } else if (typeof value === 'object' && value !== null && 'interrupt' in value) {
            const text = String(value.interrupt)
            interrupt = interrupt === undefined ? text : `${interrupt}\n\n${text}`
            granting = false
            mcp.clear()
            restart ||=
              grants.length > 0 ||
              addDirs.length > 0 ||
              process.env.FLEET_WORKSPACE === 'untrusted' ||
              ('restart' in value && value.restart === true)
            // An unanswered question would hold the turn open past the cancel.
            for (const [id, answerIt] of asked) {
              answerIt(null)
              asked.delete(id)
            }
            void ctx.notify(acp.methods.agent.session.cancel, { sessionId })
          }
        }
        offset = end + 1
      }, 300).unref()

    while (!restart && (queue.length > 0 || steering.size > 0)) {
      if (queue.length === 0) {
        await Promise.all(steering)
        continue
      }
      const text = queue.shift() as string
      out({ relay: 'steered' })
      // Cleared here, not after: a resumed session's replayed history arrives before the first prompt.
      granting = grants.length > 0 && last === undefined
      busy = true
      spokeIdle = false
      const r = await ctx.request(acp.methods.agent.session.prompt, prompted(text)).catch((error: unknown) => fail(reason(error)))
      granting = false
      mcp.clear()
      busy = false
      last = r
      promptDone(r)
      if (interrupt !== undefined && !restart) {
        out({ relay: 'interrupted' })
        queue.unshift(interrupt)
        interrupt = undefined
      }
    }
    // The connection fixes extra directories and enabled servers. Only the plugin can validate
    // the replacement message and reopen the session with its own roots, mode and trust settings.
    if (restart) out({ relay: 'restart' })
    return last
  })

out({ relay: 'done', stopReason: result?.stopReason ?? null })
cancel = async () => {}
await stop(0)
