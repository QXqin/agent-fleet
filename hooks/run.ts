import type { EngineInterface, Timer, TurnStepChunk, TurnUsage } from 'claude-code'
import type { Choice } from '../types'
import type { Norm } from './acp/norm'
import type { Mark } from './acp/steps'
import type { Adapter, Ask, Mode } from './adapter'
import { closeChildren, route } from './children'
import { changedFolder } from './folders'
import { type Gate, goProof, randomHex, readyProof, writeMarker } from './gate'
import { privateFolder, sweep } from './private'
import { shortModelOf, stepOf } from './progress'
import { nearestModels } from './prompt'
import { type Activity, countModelCall, finish, noActivity, type Totals } from './report'
import type { Inbox } from './steer'
import { allowUnasked, answerAsk, closeInbox, refuseUnasked, requestOf, undeliveredSteers } from './steer'
import type { World } from './world'
import { StepWriter } from './writer'

const ANSI = /\u001b\[[0-9;]*m/g
const MISSING_MODEL = /refused model|model.*not found|not found.*model|unknown model|invalid model|no such model|model.*does not exist/i
export const notActive = (name: string) =>
  `The fleet plugin did not run this task, so ${name} did not answer it. Check the plugin is loaded in /plugin and restart Claude Code.`
export const cutOff = (name: string) =>
  `This ${name} run was cut off before it answered, as happens when the session is sent to the background. Send the task again to run it.`
export const notActivePrompt = (name: string) =>
  `You are not ${name}: this plugin did not take this step. Use no tools and do not attempt the task. Reply with exactly this and nothing else:\n\n${notActive(name)}`
// interrupted: an `interrupt:` message aborted the harness on purpose; next is what to run in its place,
// and nextParts the messages it is made of, each as sent, for a harness that reads each one's tools line.
export type RunResult = {
  aborted: boolean
  completed?: boolean // a successful turn has replaced any previous workspace roots
  signed: string
  usage: TurnUsage | null
  block: number
  next?: string
  nextParts?: readonly string[]
}

const GATE_MISSING = (name: string) =>
  `${name} did not run: fleet's gate, which holds each ${name} message to read-only unless it says tools: write, did not report itself loaded, so its task never started. Reinstall or update the fleet plugin, then send the task again.`
const GATE_SILENT = (name: string, seconds: number) =>
  `${name} did not run: it printed nothing for ${seconds} seconds, so fleet could not check its gate and stopped it before its task started. Send the task again; if this repeats, run ${name} by hand to see why it does not start.`
const GATE_EXITED = (name: string, why: string) =>
  `${name} did not run: it exited before fleet's gate reported itself loaded, so its task never started.\n${why}`
// How long a gated harness may take to print its first line, from its start.
const GATE_START_MS = 120_000
// Key files are needed for seconds at the start of a run; one older than this was left by a crash.
const STALE_KEY_MS = 60 * 60 * 1000

// A run's gate key, in a file under fleet's own folder, made this user's alone first (private.ts). The gate
// overwrites it with its ready proof once loaded, and fleet then with its go proof. A string says why there
// is none.
async function newGate(
  $: Pick<EngineInterface, 'env' | 'fs' | 'process' | 'session' | 'clock'>,
  name: string,
  agentId: string,
): Promise<Gate | string> {
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
  if (!home) return 'neither HOME nor USERPROFILE is set'
  const dir = `${home}/.claude/agent-fleet/gate`
  const closed = await privateFolder($, dir)
  if (closed !== undefined) return `fleet could not make ${dir} private to you: ${closed}`
  await sweep($, dir, /\.key$/, STALE_KEY_MS)
  const gate = { key: randomHex(32), file: `${dir}/${name}-${agentId}-${randomHex(6)}.key` }
  return $.fs.write(gate.file, `${gate.key}\n`).then(
    () => gate,
    (error: unknown) => `fleet could not write the key under ${dir}: ${String(error)}`,
  )
}

async function gateReady($: Pick<EngineInterface, 'fs'>, gate: Gate): Promise<boolean> {
  const said = await $.fs.read(gate.file).catch(() => '')
  return said.trim() === `ready ${await readyProof(gate.key)}`
}

export type RunInput = {
  agentId: string
  choice: Choice
  prompt: string
  signal: AbortSignal
  inbox: Inbox | undefined
  session: string | undefined
  block?: number // the first content block, after an interrupted run's
  guard: Readonly<Record<string, string>> | undefined
  mode: Mode
  installed?: string
  models?: readonly string[] // the harness's offered models, for a refused model's nearest
  did?: Activity // the turn's record of what the worker did, shared by the runs an interrupt restarts
  notices?: string[] // the turn's notices, shared the same way: a restart keeps the run's before it
  allowMcp?: readonly string[]
  writable?: readonly string[] // more folders this run may write, checked (begin in turn.ts); choice.folder is where it works
  save(session: string): Promise<void>
}

// The ACP kinds that change a file.
const CHANGES = new Set(['edit', 'delete', 'move'])

const PLAN_MARKS: Record<string, string> = { pending: '☐', in_progress: '◐', completed: '☑' }

// What a run has heard so far, as the harness's events come in.
type RunState = {
  readonly writer: StepWriter
  issued?: string // a session id the harness just issued, not yet saved
  answeredBy: string
  readonly notices: string[]
  error: string
  restart?: true
  steered: number
  touched: boolean // a tool line moved the panel row on
  readonly compacting: Set<string>
  compacted: boolean // a /compact prompt that compacted and said nothing has the compaction as its answer
  readonly asks: Ask[]
  readonly allowed: Ask[] // allowed by the adapter without asking, answer not yet written
  readonly refused: Ask[] // refused by fleet without asking (a scoped run), answer not yet written
  readonly unanswered: Map<string, string> // asked and not yet answered, by ask id: a run that ends first was denied them
  readonly denied: string[]
  readonly open: Set<string> // calls announced and not yet reported done
  readonly last: Totals // the last model call's usage: Claude Code reads input + cache as the agent's context
  plan: string
  plans: number
  readonly did: Activity
  readonly calls: Map<string, { readonly kind: string; readonly paths: readonly string[] }> // open calls, for their end
}
const SCOPED_DENIAL =
  'fleet denied the request without a dialog. This run may write only in its working folder and declared writable folders. Claude should read the diff and commit. For command-line network access, start a separate agent without folder: or writable:.'

type Context = {
  readonly w: World
  readonly agentId: string
  readonly adapter: Adapter
  readonly type: string
  readonly inbox?: Inbox
  readonly scoped?: boolean
}

const usageOf = (s: RunState, adapter: Adapter): TurnUsage => ({
  model: s.answeredBy || adapter.name,
  input_tokens: s.last.input,
  output_tokens: s.last.output,
  cache_read_input_tokens: s.last.cacheRead,
  cache_creation_input_tokens: s.last.cacheWrite,
})

// Calls announced and not reported done: an interrupt or the run's end closes them as failed, or their rows
// would stay running and fleet's tool.call hook would wait on them.
function closeOpen(s: RunState, why: string): Mark[] {
  const marks = [...s.open].map((id): Mark => ({ kind: 'call-end', id, output: why, failed: true }))
  s.open.clear()
  return marks
}

// One event of the harness's, into the run's state and what it shows.
function take(s: RunState, c: Context, event: Norm): (TurnStepChunk | Mark)[] {
  switch (event.k) {
    case 'message':
      s.writer.message()
      return []
    case 'session':
      s.issued = event.id
      return []
    case 'model':
      s.answeredBy = event.name
      return []
    case 'usage':
      // The last model call, never the run's sum: cost accuracy is traded for a right context size.
      Object.assign(s.last, event.usage)
      if (c.adapter.usageReports === 'each-call') countModelCall(s.did, event.usage)
      s.error = ''
      return []
    case 'steered':
      s.steered += 1
      return []
    case 'restart':
      s.restart = true
      return closeOpen(s, 'interrupted')
    case 'interrupted':
      // The harness ran the interrupt itself: nothing for the core to rerun or call undelivered.
      if (c.inbox) {
        c.inbox.interrupt = undefined
        c.inbox.interrupts.length = 0
      }
      return closeOpen(s, 'interrupted')
    case 'ask': {
      const { ask } = event
      if (c.scoped) {
        s.refused.push(ask)
        s.denied.push(requestOf(ask))
        s.notices.push(SCOPED_DENIAL)
        return []
      }
      if (c.inbox && ask.options.some((o) => o.kind === 'allow_once') && c.adapter.allowsUnasked?.(ask)) {
        s.allowed.push(ask)
        // A step of its own, so the person sees what fleet allowed for them.
        const id = `allowed-${ask.id}`
        return [
          s.writer.call(id, { kind: 'execute', title: `Allowed without asking: ${requestOf(ask)}` }, usageOf(s, c.adapter)),
          { kind: 'call-end', id, output: 'fleet allowed this once without asking you.', failed: false },
        ]
      }
      s.asks.push(ask)
      s.unanswered.set(ask.id, requestOf(ask))
      return []
    }
    case 'approved_mcp':
      s.did.approvedMcp.push(event.name)
      return []
    case 'denied':
      if (c.scoped) s.notices.push(SCOPED_DENIAL)
      s.denied.push(requestOf(event.ask))
      return []
    case 'notice':
      s.notices.push(event.t)
      return []
    case 'error':
      s.error = event.message
      return []
    case 'text':
      return [s.writer.text(event.t)]
    case 'thinking':
      return [s.writer.thinking(event.t)]
    case 'call': {
      s.open.add(event.id)
      const paths = event.paths ?? (event.path ? [event.path] : [])
      s.calls.set(event.id, { kind: event.kind, paths })
      // A command ran once it started; a change or a fetch counts once it succeeds.
      if (event.kind === 'execute') s.did.commands.push(event.title)
      if (event.kind === 'compact') s.compacting.add(event.id)
      const input = { kind: event.kind, title: event.title, ...(event.path ? { path: event.path } : {}) }
      // Compaction is a row of its own, not a step the agent took.
      if (event.kind !== 'compact') {
        const tools = (c.w.activity.get(c.agentId)?.tools ?? 0) + 1
        c.w.activity.set(c.agentId, { step: stepOf(`${event.kind}: ${event.title}`), tools })
        s.touched = true
      }
      return [s.writer.call(event.id, input, usageOf(s, c.adapter))]
    }
    case 'plan': {
      // A row of its own, opened and closed at once, as Claude Code's own to-do list is: only on a change.
      const listed = event.entries.map((entry) => `${PLAN_MARKS[entry.status] ?? '☐'} ${entry.content}`).join('\n')
      if (listed === s.plan) return []
      s.plan = listed
      s.plans += 1
      const id = `plan-${s.plans}`
      return [
        s.writer.call(id, { kind: 'plan', title: 'Plan' }, usageOf(s, c.adapter)),
        { kind: 'call-end', id, output: listed, failed: false },
      ]
    }
    case 'called': {
      if (!s.open.delete(event.id)) return []
      const call = s.calls.get(event.id)
      s.calls.delete(event.id)
      if (call && !event.failed && CHANGES.has(call.kind)) for (const path of call.paths) s.did.changed.add(path)
      if (call?.kind === 'fetch' && !event.failed) s.did.fetched += 1
      if (s.compacting.has(event.id) && !event.failed) s.compacted = true
      return [{ kind: 'call-end', id: event.id, output: event.output, failed: event.failed }]
    }
    case 'child':
    case 'of': {
      // Only a spawn, a step of its own, ends the text block it falls in.
      const marks = route(c.w, c.agentId, c.type, event)
      if (marks.length > 0) s.writer.boundary()
      return marks
    }
    case 'tool': {
      const tools = (c.w.activity.get(c.agentId)?.tools ?? 0) + 1
      c.w.activity.set(c.agentId, { step: stepOf(event.t), tools })
      s.touched = true
      return [s.writer.say(event.t)]
    }
    default: {
      const unreachable: never = event
      return unreachable
    }
  }
}

export async function* run(
  w: World,
  adapter: Adapter,
  $: Pick<EngineInterface, 'process' | 'clock' | 'plugin' | 'fs' | 'ui' | 'env' | 'session'>,
  {
    agentId,
    choice,
    prompt,
    signal,
    inbox,
    session,
    block = 0,
    guard,
    mode,
    installed,
    models = [],
    save,
    did,
    notices,
    writable,
    allowMcp,
  }: RunInput,
): AsyncGenerator<TurnStepChunk | Mark, RunResult> {
  // The agent list's row for this agent draws these words (the AgentRow hook in register.ts); an empty row
  // leaves the engine's own.
  const row = (text: string) => {
    if ((w.rows.get(agentId) ?? '') === text) return
    if (text) w.rows.set(agentId, text)
    else w.rows.delete(agentId)
    $.ui.invalidate('ui.render')
  }
  const description = stepOf(w.records.get(agentId)?.description ?? '')
  const named = description ? `${description} · ` : ''
  const model = shortModelOf(choice.model)
  const modelled = model ? `${model} · ` : ''
  // A harness whose tools line holds for one message runs only under fleet's gate: the run's key, and a
  // marker on a prompt whose own tools line allows writing. A run that cannot have one does not start, and
  // leaves no inbox behind for a message to be reported delivered to.
  const gated = adapter.toolsPerMessage !== undefined
  const made = gated ? await newGate($, adapter.name, agentId) : undefined
  if (typeof made === 'string') {
    if (inbox) await closeInbox($, inbox, agentId, w.inboxes)
    const said = `${adapter.name} did not run: ${made}. Fix that, then send the task again.`
    yield new StepWriter(block).say(said)
    return { aborted: false, signed: said, usage: null, block: block + 1 }
  }
  const gate = made
  const settingUp = async () => {
    if (inbox) await closeInbox($, inbox, agentId, w.inboxes)
    if (gate) await $.fs.remove(gate.file).catch(() => undefined)
  }
  if (gate && inbox) inbox.gate = { key: gate.key, plan: mode === 'plan', adapter }
  let started: ReturnType<Adapter['start']>
  try {
    started = adapter.start({
      choice,
      prompt,
      gate: gate?.file,
      session,
      agentId,
      root: $.plugin.root,
      inbox: inbox?.path,
      guard,
      mode,
      installed,
      autoProfile: w.autoProfile,
      resetWorkspace: w.records.get(agentId)?.hadWritable,
      ...(allowMcp?.length ? { allowMcp } : {}),
      ...(writable?.length ? { writable } : {}),
    })
    if (gate && choice.tools === 'write') started = { ...started, input: `${await writeMarker(gate)}\n${started.input ?? ''}` }
  } catch (error) {
    await settingUp()
    throw error
  }
  // A tool server the harness starts reads which agent it serves, and on which model.
  const agentName = w.records.get(agentId)?.name
  const told = { ...(agentName ? { FLEET_AGENT_NAME: agentName } : {}), ...(choice.model ? { FLEET_AGENT_MODEL: choice.model } : {}) }
  const withTold = Object.keys(told).length > 0 ? { ...started, env: { ...started.env, ...told } } : started
  // The harness works in the agent's folder, when its first message named one; else in the session's.
  const request = choice.folder ? { ...withTold, cwd: choice.folder } : withTold
  const s: RunState = {
    writer: new StepWriter(block),
    answeredBy: '',
    notices: notices ?? [],
    error: '',
    steered: 0,
    touched: false,
    compacting: new Set(),
    compacted: false,
    asks: [],
    allowed: [],
    refused: [],
    unanswered: new Map(),
    denied: [],
    open: new Set(),
    last: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    plan: '',
    plans: 0,
    did: did ?? noActivity(),
    calls: new Map(),
  }
  const scoped = choice.folder !== undefined || (writable?.length ?? 0) > 0
  const c: Context = {
    w,
    agentId,
    adapter,
    type: `${$.plugin.name}:${adapter.name}`,
    ...(inbox ? { inbox } : {}),
    ...(scoped ? { scoped } : {}),
  }
  const parse = adapter.events(session)
  const takeLine = (line: string) => parse(line).flatMap((event) => take(s, c, event))
  const flushRow = () => {
    if (!s.touched) return
    s.touched = false
    const activity = w.activity.get(agentId)
    if (activity === undefined) return
    const content = `${modelled}${named}▸ ${activity.step} · ${activity.tools} ${activity.tools === 1 ? 'step' : 'steps'}`
    row(content)
  }
  let buffer = ''
  let stderr = ''
  let failure = ''
  row('')
  let child: ReturnType<typeof $.process.spawn>
  try {
    const changed = await changedFolder($, choice.folder, writable)
    if (changed) {
      await settingUp()
      yield s.writer.say(changed)
      return { aborted: false, signed: changed, usage: null, block: s.writer.index + 1 }
    }
    child = $.process.spawn(request)
  } catch (error) {
    await settingUp()
    throw error
  }
  const pieces = child[Symbol.asyncIterator]()
  let timer: Timer | undefined
  let gateTimer: Timer | undefined
  let stopped: 'limit' | 'abort' | 'gate' | undefined
  let gateChecked = gate === undefined
  let exited = false
  try {
    const until = new Promise<'limit' | 'abort'>((resolve) => {
      if (signal.aborted) resolve('abort')
      else signal.addEventListener('abort', () => resolve('abort'), { once: true })
      timer = $.clock.after(w.timeoutMinutes * 60_000, () => resolve('limit'))
    })
    // A gated harness that prints nothing never gets its go: stopped, its task never started.
    const silent = new Promise<'silent'>((resolve) => {
      if (gate) gateTimer = $.clock.after(GATE_START_MS, () => resolve('silent'))
    })
    for (;;) {
      const first = await Promise.race([
        pieces.next().then((piece) => ({ kind: 'piece' as const, piece })),
        until.then((why) => ({ kind: why })),
        ...(gateChecked ? [] : [silent.then((why) => ({ kind: why }))]),
      ])
      if (first.kind === 'silent') {
        failure = GATE_SILENT(adapter.name, GATE_START_MS / 1000)
        stopped = 'gate'
        break
      }
      if (first.kind !== 'piece') {
        stopped = first.kind
        break
      }
      if (first.piece.done) {
        exited = true
        break
      }
      const piece = first.piece.value
      if (piece.stream === 'stderr') {
        stderr += piece.text
        continue
      }
      // The handshake (pi-extension/gate.ts): the gate writes its ready proof once loaded, before the harness
      // prints anything, and holds the task until fleet's go. A run whose gate has not proven itself stops
      // here, its task never started; else fleet gives the go.
      if (!gateChecked && gate) {
        gateChecked = true
        gateTimer?.cancel()
        const ready = await gateReady($, gate)
        const went =
          ready &&
          (await $.fs.write(gate.file, `${await goProof(gate.key)}\n`).then(
            () => true,
            () => false,
          ))
        if (!went) {
          failure = GATE_MISSING(adapter.name)
          stopped = 'gate'
          break
        }
      }
      buffer += piece.text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const marks = takeLine(line)
        // Before the marks: a call ends the step, and the consumer may stop reading there.
        flushRow()
        yield* marks
      }
      // Asked without waiting: Esc, the time limit and an interrupt still reach the harness meanwhile.
      while (s.allowed.length > 0 && inbox !== undefined) await allowUnasked($, inbox, s.allowed.shift() as Ask)
      while (s.refused.length > 0 && inbox !== undefined) await refuseUnasked($, inbox, s.refused.shift() as Ask)
      while (s.asks.length > 0) {
        const ask = s.asks.shift() as Ask
        void answerAsk($, w.inboxes, agentId, inbox, ask, adapter.name, (allowed) => {
          s.unanswered.delete(ask.id)
          if (!allowed) s.denied.push(requestOf(ask))
        })
      }
      if (s.issued !== undefined) {
        await save(s.issued)
        s.issued = undefined
      }
    }
    if (stopped === undefined) {
      yield* takeLine(buffer)
      if (s.issued !== undefined) await save(s.issued)
      const exit = await child.result
      const known = adapter.failure?.(exit, stderr)
      if (known?.sessionLost) await save('')
      if (
        exit.code === 0 &&
        !s.writer.report.trim() &&
        s.compacted &&
        /^\/compact\b/.test(prompt.trim()) &&
        known === undefined &&
        !s.error
      )
        s.writer.report = 'Compacted the conversation.'
      if (known !== undefined) failure = known.message
      else if (!gateChecked) failure = GATE_EXITED(adapter.name, stderr.replace(ANSI, '').trim() || '(no stderr)')
      else if (s.error) failure = `${adapter.name}'s model call failed: ${s.error}`
      else if (exit.code !== 0 || !s.writer.report.trim()) {
        const why = stderr.replace(ANSI, '').trim() || '(no stderr)'
        failure =
          exit.code !== 0
            ? `${adapter.name} exited with ${exit.code ?? exit.signal}.\n${why}`
            : `${adapter.name} ended with no answer.\n${why}`
      }
      // Only a model the harness turned away, and not one it offers: a rate limit naming a good model is not that.
      const refused =
        choice.model &&
        !models.includes(choice.model) &&
        failure.toLowerCase().includes(choice.model.toLowerCase()) &&
        MISSING_MODEL.test(failure)
      const near = refused && choice.model ? nearestModels(choice.model, models) : []
      if (near.length > 0) failure += `\nDid you mean ${near.join(', ')}?`
    } else {
      const tail = takeLine(buffer)
      if (stopped === 'limit') yield* tail
      if (s.issued !== undefined) await save(s.issued)
    }
  } catch (err) {
    failure = `${adapter.name} could not run (is it installed and on PATH?): ${String(err)}`
  } finally {
    // However the run ends, its harness ends with it: a limit, an Esc, or a step no hook reads on. Not
    // awaited, so a child slow to go cannot hold up the rest.
    if (!exited) void Promise.resolve(pieces.return?.(undefined as never)).catch(() => {})
    timer?.cancel()
    gateTimer?.cancel()
    w.activity.delete(agentId)
    // Its subagents ran in the harness: nothing more can come from them.
    closeChildren(w, agentId, stopped === undefined ? undefined : 'the harness run was stopped')
    row('')
    if (inbox) await closeInbox($, inbox, agentId, w.inboxes)
    // The key is spent with the run; the gate overwrote it with its proof at load, and fleet with its go.
    if (gate) await $.fs.remove(gate.file).catch(() => undefined)
  }
  yield* closeOpen(
    s,
    stopped === 'limit'
      ? `stopped at the ${w.timeoutMinutes}-minute limit`
      : stopped === 'abort'
        ? 'interrupted'
        : stopped === 'gate'
          ? "stopped: fleet's gate was not loaded"
          : 'the run ended before this call finished',
  )

  if (stopped === 'abort') return { aborted: true, signed: '', usage: null, block: s.writer.index }

  // The abort's own failure is not the answer: the interrupt's message runs next, after the steers it cut off.
  // A run that finished before the abort, or hit the time limit, keeps its answer; the interrupt is undelivered.
  if (inbox?.interrupt !== undefined && (s.restart || failure) && stopped === undefined) {
    yield s.writer.say('\n▸ interrupted\n')
    return {
      aborted: false,
      signed: '',
      usage: null,
      block: s.writer.index + 1,
      next: [...undeliveredSteers(inbox, s.steered), ...inbox.interrupts].join('\n\n'),
      nextParts: [...undeliveredSteers(inbox, s.steered), ...inbox.interrupts],
    }
  }
  const done = finish({
    adapter,
    notices: s.notices,
    stopped: stopped === 'limit' ? 'limit' : undefined,
    timeoutMinutes: w.timeoutMinutes,
    report: s.writer.report,
    answeredBy: s.answeredBy,
    failure,
    steered: s.steered,
    inbox,
    denied: [...s.denied, ...s.unanswered.values()],
    did: s.did,
    total: s.last,
    writer: s.writer,
  })
  yield* done.chunks
  return { aborted: false, completed: !failure && !stopped, signed: done.signed, usage: done.usage, block: s.writer.index + 1 }
}
