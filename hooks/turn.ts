import type { StreamHook, Timer, TurnStepChunk, TurnStepResult } from 'claude-code'
import type { Choice } from '../types'
import { endJob, type Job, type Mark, pump } from './acp/steps'
import { type Adapter, type Mode, readOnlyTools } from './adapter'
import { childRun } from './children'
import { placesOf } from './folders'
import { deliver, HANDBACK_TOOL, handbackAsked, respond, textChunks } from './handback'
import { relayReady } from './install'
import { cachedModels } from './models'
import { BRIEF_BYTES, defaultModel, hasPermissionLine, helpOf, isDrivePath, modelOf, promptOf } from './prompt'
import { type AgentRecord, recordOf, updateRecord } from './record'
import { noActivity } from './report'
import { cutOff, type RunResult, run } from './run'
import { openInbox } from './steer'
import type { Turn, World } from './world'

// Between the worker note and the person's task, so the task reads unchanged.
export const WORKER_NOTE_BREAK = '\n\n---\n\n'

// Codex and pi read AGENTS.md, never CLAUDE.md: a project with only CLAUDE.md is pointed to it.
export const CLAUDE_MD_POINTER =
  'This project keeps its instructions in CLAUDE.md at the root of the project. Read it before you start. Where it and the task below differ, the task wins.'

// Send the initial note and refresh it as scope changes. A slash command must stay first to run,
// and an empty message stays empty. onlyClaudeMd: the session folder
// holds CLAUDE.md and no AGENTS.md. projectConfigOff: the run keeps the project's harness config from loading.
export function notedPrompt(
  adapter: Pick<Adapter, 'workerNote'>,
  task: string,
  includeNote: boolean,
  readOnly: boolean,
  onlyClaudeMd = false,
  projectConfigOff = false,
  scoped = false,
  allowMcp: readonly string[] = [],
): string {
  if (task === '' || task.startsWith('/')) return task
  const parts = includeNote
    ? [adapter.workerNote?.(readOnly, projectConfigOff, scoped), onlyClaudeMd ? CLAUDE_MD_POINTER : undefined].filter(Boolean)
    : []
  if (allowMcp.length)
    parts.push(`For this message only, you may use these MCP tools for the task, including in read-only mode: ${allowMcp.join(', ')}.`)
  return parts.length > 0 ? `${parts.join(' ')}${WORKER_NOTE_BREAK}${task}` : task
}

type StepHook = StreamHook<'turn.step'>
type Engine = Parameters<StepHook>[0]
type Step = Parameters<StepHook>[1]

// Which harness runs an agent, from its record; else from agent.list, for an agent spawned before fleet loaded.
// The record comes first: the new process of a session sent to the background resumes the agent as
// general-purpose, and its step would go to Claude under the harness's model name.
export async function adapterOf(w: World, $: Engine, agentId: string): Promise<Adapter | undefined> {
  if (w.others.has(agentId)) return undefined
  const record = await recordOf(w, $, agentId)
  const known = record ? w.adapters.get(record.harness) : undefined
  if (known) return known
  const agent = (await $.agent.list()).find((a) => a.id === agentId)
  // A spawn hook still between starting the agent and writing its record: its record, not a guess.
  if (agent !== undefined && w.starting.size > 0) {
    await settled($, w.starting)
    const written = w.records.get(agentId)
    if (written) return w.adapters.get(written.harness)
  }
  // Not listed yet: decide on a later step rather than caching a guess.
  if (agent === undefined) return undefined
  const [plugin, name = ''] = agent.type.split(':')
  const adapter = plugin === $.plugin.name ? w.adapters.get(name) : undefined
  // The spawn's mode is unknown here, so the strictest: a read-only run, never one with more permission than
  // the person gave. In memory only, so a store that failed to answer cannot lose the real record.
  if (adapter) w.records.set(agentId, { harness: adapter.name, handback: false, mode: 'plan', rebuilt: true })
  else w.others.add(agentId)
  return adapter
}

// The agent's record as a step of turnId reads it: the terms (mode and handback) of the resume that started
// that turn, whether it is still under way or accepted, never another resume's; for any other turn the
// record's own. Everything else is the record's, read live, so a session saved mid-run is seen.
export function withResume(w: World, agentId: string, turnId: string, record: AgentRecord): AgentRecord {
  const terms = w.turnTerms.get(turnId) ?? w.resuming.get(agentId)?.find((entry) => entry.turnId === turnId)?.terms
  if (terms === undefined) return record
  return new Proxy(record, {
    get: (target, key) => (Object.hasOwn(terms, key) ? terms[key as keyof typeof terms] : target[key as keyof AgentRecord]),
  })
}

// Waits for the spawns under way, at most SPAWN_WAIT_MS: a spawn that never returns leaves the guess.
const SPAWN_WAIT_MS = 5000
async function settled($: Engine, starting: ReadonlySet<Promise<void>>): Promise<void> {
  let timer: Timer | undefined
  const waited = new Promise<void>((resolve) => {
    timer = $.clock.after(SPAWN_WAIT_MS, resolve)
  })
  await Promise.race([Promise.allSettled([...starting]), waited])
  timer?.cancel()
}

// The spawn's terms, or the engine's handback reminder in the agent's conversation.
async function handbackOf($: Engine, agentId: string, record: AgentRecord): Promise<boolean> {
  return record.handback || (await handbackAsked($, agentId))
}

// Walks up from the session's folder: relative paths resolve there, and the root is its own parent.
// Says `unchecked` when it cannot finish (a stat refused, or a hook withheld realPath): not proven clean.
async function foundAbove(
  $: Engine,
  folder: string,
  harmless: readonly string[],
  skip?: string,
  base?: string, // the folder to start in; none: the session's
): Promise<string | 'unchecked' | undefined> {
  let prefix = base ? `${base.replace(/[\\/]+$/, '')}/` : ''
  for (let depth = 0; depth < 64; depth += 1) {
    const found = await $.fs.stat(`${prefix}${folder}`, { resolve: true }).catch(() => undefined)
    const hit = found !== undefined && skip !== undefined && found.realPath === skip ? undefined : found
    if (hit !== undefined && hit.kind !== 'dir') return hit.realPath ?? `${prefix}${folder}`
    if (hit?.kind === 'dir') {
      // A folder that cannot be listed is not proven harmless.
      const entries = await $.fs.list(`${prefix}${folder}`).catch(() => undefined)
      if (entries === undefined || entries.some((entry) => !harmless.includes(entry.name))) return hit.realPath ?? `${prefix}${folder}`
    }
    const here = await $.fs.stat(prefix || '.', { resolve: true }).catch(() => undefined)
    const up = await $.fs.stat(`${prefix}..`, { resolve: true }).catch(() => undefined)
    if (!here?.realPath || !up?.realPath) return 'unchecked'
    if (here.realPath === up.realPath) return undefined
    prefix += '../'
  }
  return 'unchecked'
}

// A guard that cannot prove a read-only run safe refuses it; the string says why. It runs in the root
// folder, where no project config applies: what it lists is the person's own, which is all a run with
// its project config kept from loading has. A switch for a server that run lacks would stop it.
async function readOnlyGuard(
  $: Engine,
  adapter: Adapter,
  allowMcp: readonly string[],
): Promise<Readonly<Record<string, string>> | string | undefined> {
  const guard = adapter.readOnlyGuard
  if (!guard) return undefined
  const listed = await $.process.run(guard.argv, { timeoutMs: 15_000, cwd: '/' }).catch(() => undefined)
  return (listed?.exitCode === 0 && !listed.isStdoutTruncated ? guard.env(listed.stdout, allowMcp) : undefined) ?? guard.why
}

// A step that runs nothing: the agent's last answer again, or that its run was cut off (a session sent to
// the background, or a reload mid-run). Handed back once, when the agent hands back; Claude Code takes the
// last text as the answer even after a handback, so an answer already handed back is repeated as text.
// force: the turn's run answered without a handback and Claude Code stepped again, asking for one.
async function* replay(
  w: World,
  $: Engine,
  e: Step,
  agentId: string,
  adapter: Adapter,
  record: AgentRecord,
  force = false,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const said = record.report || cutOff(adapter.name)
  // A transcript that cannot be read leaves the spawn's terms: a replay never fails over it.
  if (!record.handedBack && (force || (await handbackOf($, agentId, record).catch(() => record.handback)))) {
    await updateRecord(w, $, agentId, { handedBack: true })
    return yield* deliver(adapter.name, e, 0, said, null)
  }
  return yield* respond(e, textChunks(said), said)
}

// A nested agent's steps: its harness subagent's rows and answer, read from its parent's run.
async function* nestedStep(
  w: World,
  $: Engine,
  e: Step,
  agentId: string,
  adapter: Adapter,
  record: AgentRecord,
  signal: AbortSignal,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  let job = w.jobs.get(agentId)
  if (job === undefined) {
    // After its answer, or a later message: the answer again.
    if (record.report !== undefined) return yield* replay(w, $, e, agentId, adapter, record)
    const abort = new AbortController()
    const handback = await handbackOf($, agentId, record)
    job = {
      turnId: e.turnId,
      gen: childRun(w, agentId, adapter.name, e, abort.signal, handback, (key) => $.fleetChildren.wait({ key })),
      held: [],
      outputs: new Map(),
      abort,
      count: 0,
    }
    w.jobs.set(agentId, job)
  }
  const result = yield* pump(w, job, e, signal, joining($, agentId, job.turnId))
  // Its answer, once it has one, for a later step and a new process. childRun has handed it back by then.
  // Handed back only if that step did: a run that could not be followed ends as text.
  if (job.final?.answer) {
    const handedBack = job.final.toolUses.some((use) => use.name === HANDBACK_TOOL)
    await updateRecord(w, $, agentId, { report: job.final.answer, handedBack })
  }
  return result
}

// A step's wait for its run's next chunk: the engine's bounded wait, see waitStep.
function joining($: Engine, agentId: string, turnId: string): () => Promise<void> {
  return () => $.fleetSteps.wait({ agentId, turnId })
}

// A run outlives the step that started it: each harness tool call ends a step with a call to fleet's
// tool, whose tool.call hook reads the run on until the harness finishes that call (answerCall), and
// the next step reads on from there. Whichever hook reads the run lends it its abort signal.
export async function* turnStep(w: World, $: Engine, e: Step, next: Parameters<StepHook>[2]) {
  const agentId = e.agentId
  if (agentId === undefined) return yield* next(e)
  const adapter = await adapterOf(w, $, agentId)
  const kept = w.records.get(agentId)
  if (adapter === undefined || kept === undefined) return yield* next(e)
  const record = withResume(w, agentId, e.turnId, kept)
  if (record.nested) {
    // One another process spawned has no parent run here: its saved answer or the cut-off, never a new run
    // of the harness on the nested agent's prompt.
    if (!w.nested.has(agentId)) return yield* replay(w, $, e, agentId, adapter, record)
    return yield* nestedStep(w, $, e, agentId, adapter, record, next.signal)
  }
  const turn = w.turns.get(e.turnId)
  if (turn?.wake) return yield* respond(e, textChunks(record.report ?? ''), record.report ?? '')
  const job = w.jobs.get(agentId)
  if (job !== undefined) {
    if (job.turnId === e.turnId) return yield* pump(w, job, e, next.signal, joining($, agentId, e.turnId))
    endJob(w, agentId)
  }
  if (turn === undefined) return yield* replay(w, $, e, agentId, adapter, record)
  if (turn.done) return yield* replay(w, $, e, agentId, adapter, record, true)
  const started = await begin(w, adapter, $, e, agentId, record, turn)
  if (typeof started === 'string') return yield* refuse(w, $, e, agentId, adapter, record, turn, started)
  w.jobs.set(agentId, started)
  return yield* pump(w, started, e, next.signal, joining($, agentId, e.turnId))
}

// Older pi records have no session or lock bit. Even an unfinished run saved an empty report.
// Capture the lock before saving a refusal, so its report never counts as a first run.
function folderLocked(record: AgentRecord): boolean {
  return record.choice?.folder !== undefined || record.session !== undefined || (record.folderLocked ?? record.report !== undefined)
}

// A refusal is the turn's answer, as a run's is: handed back when the agent hands back, and replayed by a
// later step of the turn.
async function* refuse(
  w: World,
  $: Engine,
  e: Step,
  agentId: string,
  adapter: Adapter,
  record: AgentRecord,
  turn: Turn,
  refused: string,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const handback = await handbackOf($, agentId, record).catch(() => record.handback)
  turn.done = true
  await updateRecord(w, $, agentId, { folderLocked: folderLocked(record), report: refused, handedBack: handback })
  if (handback) return yield* deliver(adapter.name, e, 0, refused, null)
  return yield* respond(e, textChunks(refused), refused)
}

// A text's length in UTF-8 bytes.
function utf8Bytes(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

// A brief line's file as text, for this message only, or why it cannot be used.
async function briefOf($: Engine, adapter: Adapter, path: string): Promise<{ text: string } | { error: string }> {
  const bad = (why: string) => ({ error: `Invalid ${adapter.name} prompt line ${JSON.stringify(`brief: ${path}`)}: ${why}` })
  // Elsewhere C:/a.md names a file under the working folder, not the absolute path it reads as.
  if (isDrivePath(path) && (await $.session.info().catch(() => undefined))?.platform !== 'windows')
    return bad('a drive path such as C:/ is absolute only on Windows; give a path from /.')
  const found = await $.fs.stat(path).catch(() => undefined)
  if (found === undefined) return bad('no file is there.')
  if (found.kind !== 'file') return bad('it is not a file.')
  if (found.size > BRIEF_BYTES) return bad(`it is ${found.size} bytes; a brief is at most ${BRIEF_BYTES}.`)
  // The cap holds on the bytes read too: the file can grow after its stat.
  const text = await $.fs.read(path, { as: 'text', length: BRIEF_BYTES + 1 }).catch(() => undefined)
  if (text === undefined) return bad('it could not be read.')
  if (utf8Bytes(text) > BRIEF_BYTES) return bad(`it is larger than ${BRIEF_BYTES} bytes; a brief is at most ${BRIEF_BYTES}.`)
  return { text: text.trim() }
}

// Everything before the run: a refusal, answered at once by turnStep; otherwise the run as a job.
async function begin(
  w: World,
  adapter: Adapter,
  $: Engine,
  e: Step,
  agentId: string,
  record: AgentRecord,
  turn: Turn,
): Promise<Job | string> {
  const ready = await prepare(w, adapter, $, agentId, record, turn)
  if (typeof ready === 'string') return ready
  const abort = new AbortController()
  // The run keeps this step's `$` for its whole life, through later steps and tool calls.
  return {
    turnId: e.turnId,
    abort,
    held: [],
    outputs: new Map(),
    count: 0,
    gen: drive(w, $, { adapter, e, turn, agentId, record, signal: abort.signal }, ready),
  }
}

// Follow-ups and interrupted runs use the same parser, checks and session settings as a first run.
async function prepare(
  w: World,
  adapter: Adapter,
  $: Engine,
  agentId: string,
  record: AgentRecord,
  turn: Turn,
): Promise<Prepared | string> {
  if (turn.parts && turn.parts.length > 1 && turn.parts.some((part) => hasPermissionLine(part, adapter.name)))
    return 'A folder:, writable: or allow-mcp: line needs a message of its own. Send these tasks separately.'
  const asked = promptOf(turn.prompt, adapter)
  if (asked.help) {
    const help = helpOf(adapter, await cachedModels($, adapter), w.named.get(adapter.name))
    return help
  }
  if (asked.error !== undefined) {
    const bad = `${asked.error}\n\n${helpOf(adapter, await cachedModels($, adapter), w.named.get(adapter.name))}`
    return bad
  }
  const held = record.choice
  // What the person allows Claude itself, as the spawn carried it: plan mode is read-only here too.
  const mode = record.mode as Mode
  const brief = asked.brief === undefined ? undefined : await briefOf($, adapter, asked.brief)
  if (brief && 'error' in brief) return `${brief.error}\n\n${helpOf(adapter, await cachedModels($, adapter), w.named.get(adapter.name))}`
  const task = brief?.text ? (asked.prompt ? `${brief.text}\n\n${asked.prompt}` : brief.text) : asked.prompt
  // A first message with no model line runs the model file's default, else the default tier, never an
  // older model a config pins; a follow-up keeps its agent's model. None leaves the harness's own default.
  const first = record.session === undefined && held?.model === undefined
  const named = w.named.get(adapter.name)
  const wanted = asked.model ?? (first ? named?.default : undefined)
  const models = wanted || first ? await cachedModels($, adapter) : []
  const resolved = wanted ? modelOf(adapter, wanted, models, named) : undefined
  if (resolved && 'error' in resolved) return resolved.error
  const model = resolved ? resolved.model : first ? defaultModel(adapter, models) : undefined
  const refused = model ? adapter.modelRefused?.(model) : undefined
  if (refused) return refused
  // The prompt's own thinking line wins over a named combination's.
  const thinking = asked.thinking ?? resolved?.thinking

  // Where the agent works, and what else this message may write.
  const readOnlyRun =
    mode === 'plan' ||
    (adapter.toolsPerMessage !== undefined
      ? messagesTools(adapter, turn.parts ?? [turn.prompt]) === readOnlyTools(adapter)
      : (asked.tools ?? held?.tools) === readOnlyTools(adapter))
  const places = await placesOf($, adapter, asked, held?.folder, folderLocked(record), readOnlyRun)
  if ('error' in places) return `${places.error}\n\n${helpOf(adapter, await cachedModels($, adapter), w.named.get(adapter.name))}`

  // A harness whose tools line holds for one message keeps none: not this message's, and not one an
  // earlier release stored.
  const perMessage = adapter.toolsPerMessage !== undefined
  const { tools: heldTools, ...kept } = held ?? {}
  const merged: Choice = {
    ...kept,
    ...(heldTools && !perMessage ? { tools: heldTools } : {}),
    ...(model ? { model } : {}),
    ...(asked.tools && !perMessage ? { tools: asked.tools } : {}),
    ...(thinking ? { thinking } : {}),
    ...(places.folder ? { folder: places.folder } : {}),
  }
  const changed =
    merged.model !== held?.model || merged.tools !== held?.tools || merged.thinking !== held?.thinking || merged.folder !== held?.folder

  // An agent with no record runs read-only (adapterOf): its refusals say so, not that the person chose it.
  const anyway = record.rebuilt
    ? `fleet has no record of the permission mode this agent was spawned with, so it runs read-only. Start a new agent to run it with your current mode.`
    : 'To run it anyway, start a new agent with `tools: write`, outside plan mode; or ask a harness that can enforce read-only.'
  // Plan mode is read-only whatever tools line the prompt carries. A per-message harness runs what every
  // message of this turn allows, each by its own tools line: the strictest of them.
  const chosen: Choice =
    mode === 'plan'
      ? { ...merged, tools: readOnlyTools(adapter) }
      : perMessage
        ? { ...merged, tools: messagesTools(adapter, turn.parts ?? [turn.prompt]) }
        : merged
  const allowMcp = adapter.mcpApprovals ? (asked.allowMcp ?? []) : []
  if (!adapter.mcpApprovals && asked.allowMcp?.length)
    places.notes.push(`${adapter.name} runs without MCP, so fleet ignored the allow-mcp lines.`)
  const scoped = chosen.folder !== undefined || places.writable.length > 0
  // Codex always filters project config for folder restrictions and MCP grants, even on resume.
  const filtered = (scoped && !!adapter.writableFolders) || allowMcp.length > 0
  const project = chosen.tools === 'read' && !filtered ? adapter.projectConfig : undefined
  const ownHome = project?.own ? (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) : undefined
  const own = ownHome ? (await $.fs.stat(`${ownHome}/${project?.folder}`, { resolve: true }).catch(() => undefined))?.realPath : undefined
  // A folder that could not be checked counts as found.
  const projectConfigOff =
    project !== undefined && (await foundAbove($, project.folder, project.harmless, own, chosen.folder)) !== undefined
  const listed = chosen.tools === 'read' ? await readOnlyGuard($, adapter, allowMcp) : undefined
  if (typeof listed === 'string') {
    const refused = `${adapter.name} cannot run read-only here: ${listed}. ${anyway}`
    return refused
  }
  const guard = project && projectConfigOff ? { ...listed, ...project.env($.plugin.root) } : listed
  const newSession = record.session === undefined
  const present = async (file: string) =>
    (await $.fs.stat(chosen.folder ? `${chosen.folder}/${file}` : file).catch(() => undefined)) !== undefined
  const onlyClaudeMd = newSession && (await present('CLAUDE.md')) && !(await present('AGENTS.md'))
  const refresh = scoped || !!record.scoped || allowMcp.length > 0
  const prompt = notedPrompt(
    adapter,
    task,
    newSession || refresh,
    chosen.tools === 'read',
    onlyClaudeMd,
    projectConfigOff || filtered,
    scoped,
    allowMcp,
  )
  const ready = await relayReady(w, $, adapter, w.latest.has(adapter.name))
  if (typeof ready === 'string') return ready
  // Only this run's answer may answer a later step that runs nothing: an aborted run leaves none.
  await updateRecord(w, $, agentId, {
    report: '',
    handedBack: false,
    folderLocked: true,
    ...(places.writable.length ? { hadWritable: true } : {}),
    ...(changed ? { choice: merged } : {}),
    ...(adapter.workerNote && task && !task.startsWith('/') ? { scoped } : {}),
  })
  return {
    prompt,
    chosen,
    mode,
    installed: ready.installed,
    guard,
    writable: places.writable,
    allowMcp,
    notes: places.notes,
    notice: record.rebuilt ? anyway : undefined,
  }
}

// The tools a run of these messages gets, for a harness whose tools line holds for its own message: the
// write value only when every message's own tools line names it, else the read-only value. Messages that
// reach the harness as one are held to the strictest of them, as the gate holds a batch.
export function messagesTools(adapter: Adapter, messages: readonly string[]): string {
  const readOnly = adapter.toolsPerMessage ?? readOnlyTools(adapter)
  if (messages.length === 0) return readOnly
  const each = messages.map((message) => promptOf(message, adapter).tools ?? readOnly)
  return each.every((tools) => tools === each[0]) ? (each[0] ?? readOnly) : readOnly
}

// What one run needs, settled before it starts.
type Drive = {
  adapter: Adapter
  e: { turnId: string; index: number }
  turn: Turn
  agentId: string
  record: AgentRecord
  signal: AbortSignal
}

type Prepared = {
  prompt: string
  chosen: Choice
  mode: Mode
  installed: string | undefined
  guard: Readonly<Record<string, string>> | undefined
  allowMcp: readonly string[]
  writable: readonly string[] // more folders this message may write, checked
  notes: readonly string[] // why a line of the message did nothing, said at the end of the answer as the relay's notices are
  notice: string | undefined // why fleet chose read-only when the person did not, said after the answer
}

async function* drive(w: World, $: Engine, d: Drive, initial: Prepared): AsyncGenerator<TurnStepChunk | Mark, TurnStepResult> {
  const { adapter, e, turn, agentId, record, signal } = d
  let current = initial
  let block = 0
  let result: RunResult
  // One record of what the worker did for the whole turn, across the runs an interrupt restarts.
  const did = noActivity()
  // And one list of what the relay could not guarantee, which a restart must not lose.
  const notices: string[] = []
  // An interrupted run is followed at once by its message, on the same session.
  for (;;) {
    const { chosen: choice, prompt, mode, installed, guard, writable, allowMcp } = current
    notices.push(...current.notes)
    const models = choice.model ? await cachedModels($, adapter) : []
    const session = record.session
    const inbox = await openInbox($, adapter.name, agentId, w.inboxes, writable.length > 0 || allowMcp.length > 0)
    // Check before cancelling. prepare checks again after the worker stops, in case a path changed.
    if (inbox)
      inbox.checkPermissions = async (text) => {
        const asked = promptOf(text, adapter)
        if (asked.error) return asked.error
        const readOnly = mode === 'plan' || (asked.tools ?? choice.tools) === readOnlyTools(adapter)
        const checked = await placesOf($, adapter, asked, choice.folder, true, readOnly)
        return 'error' in checked ? checked.error : undefined
      }
    result = yield* run(w, adapter, $, {
      agentId,
      choice,
      prompt,
      signal,
      inbox,
      session,
      mode,
      installed,
      models,
      did,
      notices,
      block,
      guard,
      writable,
      allowMcp,
      // Saved the moment the harness issues it: a reload mid-run must not lose the session.
      save: async (id) => {
        if (id !== session) await updateRecord(w, $, agentId, { session: id })
      },
    })
    // A slash command or empty prompt may finish without starting a turn that persists the new roots.
    if (record.hadWritable && !writable.length && result.completed && prompt && !prompt.startsWith('/'))
      await updateRecord(w, $, agentId, { hadWritable: false })
    if (result.next === undefined) break
    if (signal.aborted) return yield* respond(e, [{ kind: 'stop', stopReason: 'end_turn', usage: null }], '')
    block = result.block
    // Ordinary interrupts are literal text, including on a failed relay's fallback. Only pi's
    // per-message tool gate reads its tools line. Keep the original model, guard and mode.
    const parts = result.nextParts ?? [result.next]
    if (!choice.folder && !writable.length && !allowMcp.length && !parts.some((part) => hasPermissionLine(part, adapter.name))) {
      const chosen =
        adapter.toolsPerMessage === undefined
          ? choice
          : {
              ...choice,
              tools: mode === 'plan' ? readOnlyTools(adapter) : messagesTools(adapter, parts),
            }
      current = { ...current, chosen, prompt: result.next, notes: [] }
      continue
    }
    const next = await prepare(w, adapter, $, agentId, record, { prompt: result.next, parts: result.nextParts })
    if (typeof next === 'string') {
      yield { kind: 'text', index: block, text: next }
      result = { aborted: false, signed: next, usage: null, block: block + 1 }
      break
    }
    current = next
  }
  if (result.aborted) return yield* respond(e, [{ kind: 'stop', stopReason: 'end_turn', usage: null }], '')
  // The run has answered: a transcript that cannot be read must not cost the answer.
  const handback = await handbackOf($, agentId, record).catch(() => record.handback)
  turn.done = true
  const answer = current.notice ? `${result.signed}\n\n${current.notice}` : result.signed
  await updateRecord(w, $, agentId, { report: answer, handedBack: handback })
  if (handback) return yield* deliver(adapter.name, e, result.block, answer, result.usage)
  return yield* respond(e, [{ kind: 'stop', stopReason: 'end_turn', usage: result.usage }], answer)
}
