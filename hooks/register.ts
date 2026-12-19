import type { EngineInterface, Register } from 'claude-code'
import { drawCall, drawGroup } from './acp/render'
import { answerCall, CHILD_CALL, endJob, waitStep } from './acp/steps'
import type { Adapter } from './adapter'
import { waitChild, woken } from './children'
import { respond, textChunks } from './handback'
import { HARNESSES } from './harnesses'
import { type NamedModels, registerAgent, reloadModelFile } from './model-file'
import { refreshAndCheckModels } from './model-freshness'
import { cachedModels, cachedSizes } from './models'
import { defaultModel, modelOf, promptOf } from './prompt'
import { createRecord, recordOf, updateRecord } from './record'
import { sendMessage, steer, typed } from './steer'
import { adapterOf, turnStep } from './turn'
import { pathCandidates } from './which'
import type { Resuming, World } from './world'

// Only harnesses installed at session start get an agent type: each description rides on every request.
// Looked for as the model file check looks (hooks/which.ts): on Windows by PATHEXT, quoted entries too.
// Elsewhere a file is enough: the engine reports no mode, and the run says so when it cannot start it.
async function onPath($: Pick<EngineInterface, 'env' | 'fs' | 'session'>, bin: string): Promise<boolean> {
  const path = (await $.env.get('PATH')) ?? ''
  const platform = (await $.session.info().catch(() => undefined))?.platform
  const windows = platform === undefined ? path.includes(';') : platform === 'windows'
  const pathext = windows ? await $.env.get('PATHEXT') : undefined
  const found = await Promise.all(
    pathCandidates(bin, path, pathext, windows).map((file) =>
      $.fs.stat(file).then(
        (s) => s.kind === 'file',
        () => false,
      ),
    ),
  )
  return found.includes(true)
}

// A teammate's messages arrive wrapped (<teammate-message teammate_id=… summary=…>task</teammate-message>):
// the harness gets the task alone, so its prompt lines (model:, tools:) are read from its top.
// Only a message that is nothing but envelopes is unwrapped. One linear pass: an attribute may hold a
// quoted >, and a message full of unclosed openers must not cost quadratic time.
// A SendMessage to a fleet agent that has answered resumes it with the message wrapped, so a slash
// command or a prompt line in it would not be at the top: codex-acp runs /compact only there.
const SENT = 'The coordinator sent a message while you were working:\n'
const ADDRESS = '\n\nAddress this before completing your current task.'
function fromCoordinator(text: string): string | undefined {
  if (!text.startsWith(SENT) || !text.endsWith(ADDRESS)) return undefined
  return text.slice(SENT.length, -ADDRESS.length).trim()
}
const OPEN = '<teammate-message'
const CLOSE = '</teammate-message>'
export function unwrapped(text: string): string {
  return messagesOf(text)?.join('\n\n') ?? text
}

// The messages a delivery holds, each as sent: the coordinator's one, or each envelope's; undefined when the
// text is none of these, and is the message itself. Kept apart so a harness whose tools line holds for its
// own message can read each one's line (hooks/turn.ts messagesTools).
export function messagesOf(text: string): string[] | undefined {
  const sent = fromCoordinator(text)
  if (sent !== undefined) return [sent]
  const inner: string[] = []
  let at = 0
  for (;;) {
    while (at < text.length && /\s/.test(text[at] as string)) at += 1
    if (at === text.length) break
    if (!text.startsWith(OPEN, at) || !/[\s>]/.test(text[at + OPEN.length] ?? '')) return undefined
    // The opening tag ends at the first > outside quotes.
    let quote = ''
    let end = at + OPEN.length
    for (; end < text.length; end += 1) {
      const c = text[end] as string
      if (quote) quote = c === quote ? '' : quote
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    const close = text.indexOf(CLOSE, end + 1)
    if (end >= text.length || close < 0) return undefined
    inner.push(
      text
        .slice(end + 1, close)
        .replace(/^\r?\n/, '')
        .replace(/\r?\n$/, ''),
    )
    at = close + CLOSE.length
  }
  return inner.length > 0 ? inner : undefined
}

// The tool of the server plugin.json declares as `step`, named as Claude Code names a plugin's server.
const STEP = 'mcp__plugin_fleet_step__step'

const CLAUDE = /claude|opus|sonnet|haiku|fable/i
const KEPT = 4
const DROPPED = "Earlier steps of this run were dropped from Claude Code's copy; the harness still has them."

// Claude Code reads a fleet agent's usage as its own context and refuses a step past the window, 200k for
// a model it does not know. This variable sizes only such models; with a gateway model on the main loop
// it would size that too, so fleet sets it only while Claude is the main model, and never over the
// person's own value. fleet's value is told apart by being exactly RAISED, so a reload or a /model
// switch undoes only fleet's. The process's children inherit it, as any variable.
const RAISED = String(1e9)
async function sizeWindow($: Pick<EngineInterface, 'env'>, main: string): Promise<void> {
  const now = await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
  if (now !== undefined && now !== RAISED) return
  if (CLAUDE.test(main)) {
    if (now === undefined) await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', RAISED)
  } else if (now === RAISED) await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', undefined)
}

// What the run will ask for, as turn.ts chooses it; the harness's own default is unknown until it answers.
// A tier shows as the model it names; one naming none shows as asked, and its run refuses. No model
// line shows the default tier's model, as the first message runs it.
async function choiceOf(
  $: Pick<EngineInterface, 'store'>,
  adapter: Adapter,
  prompt: string,
  named: NamedModels | undefined,
): Promise<{ model?: string; thinking?: string }> {
  const asked = promptOf(unwrapped(prompt), adapter)
  const models = await cachedModels($, adapter)
  const wanted = asked.model ?? named?.default
  if (!wanted) return { model: defaultModel(adapter, models), thinking: asked.thinking }
  const resolved = modelOf(adapter, wanted, models, named)
  return 'model' in resolved
    ? { model: resolved.model, thinking: asked.thinking ?? resolved.thinking }
    : { model: wanted, thinking: asked.thinking }
}

// Auto mode asks a local agent to end with a SubagentHandback; the engine's reminder is not in
// session.messages, so the spawn's terms are kept. A remote spawn has no field here (isolation is on
// AgentSpec, not AgentSpawnInput), and background cannot tell it from any other background spawn.
function handsBack(e: { permissionMode?: string; isTeammate?: boolean; workflow?: unknown; fork?: boolean }): boolean {
  return e.permissionMode === 'auto' && !e.isTeammate && e.workflow === undefined && !e.fork
}

// A profile name goes into codex's session mode id, so only these characters reach it.
const PROFILE_NAME = /^[A-Za-z0-9_.:-]+$/
const DEFAULT_PROFILE = 'default'

export const register: Register = (on, options) => {
  const asked = options.timeoutMinutes
  // Unset is the person's own default profile; off, or empty, keeps the dialog.
  const set = typeof options.codexAutoProfile === 'string' ? options.codexAutoProfile.trim() : DEFAULT_PROFILE
  const profile = set === 'off' ? '' : set
  const profileValid = PROFILE_NAME.test(profile)
  const world: World = {
    adapters: new Map<string, Adapter>(HARNESSES.map((adapter) => [adapter.name, adapter])),
    // The codexAcp setting: codex-acp's newest, rather than the version fleet pins.
    latest: new Set(options.codexAcp === 'latest' ? ['codex'] : []),
    ...(profileValid ? { autoProfile: profile } : {}),
    named: new Map(),
    modelText: '',
    registered: new Set(),
    timeoutMinutes: typeof asked === 'number' && Number.isFinite(asked) && asked > 0 ? asked : 30,
    turns: new Map(),
    seeds: new Map(),
    starting: new Set(),
    records: new Map(),
    installs: new Map(),
    others: new Set(),
    inboxes: new Map(),
    activity: new Map(),
    rows: new Map(),
    resuming: new Map(),
    resumes: 0,
    turnTerms: new Map(),
    spawnWatch: new Set(),
    channels: new Map(),
    nested: new Map(),
    spawns: new Map(),
    tool: STEP,
    jobs: new Map(),
    calls: new Map(),
  }
  // The engine's bounded wait for a run's next chunk (see waitStep). A noun, so the wait is not charged to the hook.
  on('engine.create', async (_, e, next) => {
    const built = await next(e)
    return {
      ...built,
      fleetSteps: {
        wait: ({ agentId, turnId }: { agentId: string; turnId: string }) =>
          waitStep(world, agentId, turnId, (wake) => built.clock.after(5_000, wake)),
      },
      fleetChildren: {
        wait: ({ key }: { key: string }) => waitChild(world, key, (wake) => built.clock.after(5_000, wake)),
      },
    }
  })
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (profile !== '' && !profileValid)
      $.ui.log(
        'fleet ignored the codexAutoProfile setting: a Codex profile name has only letters, digits, _, -, . and :. Codex agents in auto mode ask you in a dialog.',
      )
    await reloadModelFile($, world)
    // Best effort: a hook that throws is skipped whole, and the agents below must still register.
    await $.session
      .model()
      .then((main) => sizeWindow($, main))
      .catch(() => undefined)
    // Each harness tool call reaches Claude Code as a call to this tool, served by mcp/step.mts, which
    // runs nothing: its tool.call hook answers with what the harness reported. Bash would look the same,
    // but a hook that fails is skipped and the real command would run; a call nobody answers fails.
    for (const adapter of world.adapters.values()) {
      if (!(await onPath($, adapter.bin))) continue
      const models = await cachedModels($, adapter)
      void refreshAndCheckModels($, world, adapter)
      world.registered.add(adapter.name)
      await registerAgent($, world, adapter, models, await cachedSizes($, adapter))
    }
    return started
  })

  // A fleet agent's own Agent call, for its harness's subagent: approved here, since auto mode's classifier
  // judges only calls a model's request made, and fleet makes this one up.
  // Only the mode's own ask is settled here: a deny, or an ask from a rule, a setting, a hook or another
  // plugin, still stands.
  on('tool.check', { tool: 'Agent' }, async (_, e, next) => {
    const verdict = await next(e)
    const own = e.agentId !== undefined && world.records.has(e.agentId) && e.tool_use_id?.startsWith(CHILD_CALL)
    const modes = verdict.decision === 'ask' && !verdict.rule && !verdict.hook && !verdict.setting && !verdict.plugin
    return own && modes ? { decision: 'allow', reason: "fleet's own call for its harness's subagent" } : verdict
  })

  // Typed into a fleet agent's view while it runs: Claude Code delivers it at the agent's next step, as an
  // attachment no model reads. A harness that takes steers reads it at its own next step instead.
  // Only what the person typed (here, or from their phone): a notification, a peer's or a channel's
  // message rides the same attachment and is not theirs to steer with.
  // That attachment comes by the delivery door; an organization's security mod skips an unmatched hook.
  on('session.append', { door: 'delivery' }, async ($, e, next) => {
    const inbox = e.agentId === undefined ? undefined : world.inboxes.get(e.agentId)
    const theirs = e.origin.kind === 'composer' || e.origin.kind === 'bridge'
    if (inbox !== undefined && theirs && e.message.type === 'attachment' && e.message.name === 'queued_command') {
      const message = typed(e.message.content)
      // A failed write loses the message: said, though the row is kept either way.
      if (message)
        await steer($, inbox, message).then(
          (result) => {
            if (typeof result === 'string') $.ui.log(result)
          },
          (err: unknown) => $.ui.log(`fleet could not pass your message to ${inbox.name}: ${String(err)}`),
        )
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const [plugin, name = ''] = (e.subagentType ?? '').split(':')
    const adapter = plugin === $.plugin.name ? world.adapters.get(name) : undefined
    // A harness's subagent, which fleet shows from its parent's run: no harness of its own to choose.
    const key = adapter && e.tool_use_id.startsWith(CHILD_CALL) ? world.spawns.get(e.tool_use_id) : undefined
    if (adapter && key !== undefined) {
      world.spawns.delete(e.tool_use_id)
      // In the foreground the parent's step would wait on a nested agent that waits on the parent's run.
      if (!e.background) {
        const channel = world.channels.get(key)
        if (channel) channel.read = true
        return { deny: "fleet shows a harness's subagent only as a background agent, and background tasks are off" }
      }
      const model = world.channels.get(key)?.model
      const started = await next({ ...e, model: model ?? adapter.name, ...(model ? { description: `${e.description} · ${model}` } : {}) })
      if (started.agentId) {
        world.nested.set(started.agentId, key)
        await createRecord(world, $, started.agentId, {
          harness: adapter.name,
          nested: true,
          handback: handsBack(e),
          mode: e.permissionMode ?? 'default',
          description: e.description,
        })
      }
      return started
    }
    // No request reaches Claude: the agent's model is the harness's, which Claude Code stamps on every
    // response fleet makes up. Claude Code takes gateway model ids. The task shows what was asked for.
    // A resume keeps what its agent started with; a workflow agent's description is the script's.
    if (adapter && !e.resume) await reloadModelFile($, world).catch(() => undefined)
    const choice = adapter && !e.resume ? await choiceOf($, adapter, e.prompt, world.named.get(adapter.name)) : undefined
    const shown = choice && !e.workflow ? [choice.model, choice.thinking].filter(Boolean).join(' · ') : ''
    // The agent's first step can run before next returns: adapterOf waits for this record rather than guess.
    let written = () => {}
    const writing = new Promise<void>((resolve) => {
      written = resolve
    })
    if (adapter) world.starting.add(writing)
    // A resume names its agent before it starts: the agent's first step can run before next returns, and
    // must read this spawn's mode, not the one the agent last ran with. Held beside the record until the
    // spawn is accepted, so a resume that is denied or fails leaves the record as it was; overlapping
    // resumes each hold their own, and a step reads the newest.
    const resumed = adapter && e.resume ? e.resume.agentId : undefined
    const terms = adapter ? { harness: adapter.name, handback: handsBack(e), mode: e.permissionMode ?? 'default' } : undefined
    let pending: Resuming | undefined
    if (resumed !== undefined && terms !== undefined) {
      world.resumes += 1
      pending = { gen: world.resumes, terms }
      world.resuming.set(resumed, [...(world.resuming.get(resumed) ?? []), pending])
    }
    // A turn of the agent that starts before next returns has its prompt already: no seed for a later one.
    // Watched only while this spawn is under way.
    const turned = new Set<string>()
    world.spawnWatch.add(turned)
    try {
      const started = await next(
        adapter && choice
          ? { ...e, model: choice.model ?? adapter.name, ...(shown ? { description: `${e.description} · ${shown}` } : {}) }
          : e,
      )
      if (started.agentId && adapter && terms) {
        if (!turned.has(started.agentId)) world.seeds.set(started.agentId, e.prompt)
        // The turn this resume started keeps its terms until it completes, whatever a later resume brings.
        if (pending?.turnId !== undefined) world.turnTerms.set(pending.turnId, terms)
        // agent.list may lag the first step, so the harness is learned at the spawn. mode: what the person
        // allows Claude itself, which a harness maps to its own modes.
        // A resume, or a teammate brought back, is the same agent: its session, choice and answer stay, and only
        // the spawn's terms are new.
        const kept = await recordOf(world, $, started.agentId)
        if (kept !== undefined && !kept.rebuilt)
          await updateRecord(world, $, started.agentId, {
            ...terms,
            description: e.description || kept.description,
            ...(e.name ? { name: e.name } : {}),
          })
        else await createRecord(world, $, started.agentId, { ...terms, description: e.description, ...(e.name ? { name: e.name } : {}) })
      }
      return started
    } finally {
      world.spawnWatch.delete(turned)
      // Accepted, the record now has the resume's terms; denied or failed, it never took them.
      if (resumed !== undefined && pending !== undefined) {
        const left = (world.resuming.get(resumed) ?? []).filter((entry) => entry !== pending)
        if (left.length > 0) world.resuming.set(resumed, left)
        else world.resuming.delete(resumed)
      }
      world.starting.delete(writing)
      written()
    }
  })

  on('turn.start', async (_, e, next) => {
    if (e.agentId !== undefined) {
      const rest = woken(e.text, world.nested)
      if (rest === '') {
        world.turns.set(e.turnId, { prompt: '', wake: true })
        return next(e)
      }
      for (const watched of world.spawnWatch) watched.add(e.agentId)
      // A resume under way whose turn this is: the oldest not yet bound to one.
      const resuming = world.resuming.get(e.agentId)?.find((entry) => entry.turnId === undefined)
      if (resuming) resuming.turnId = e.turnId
      const parts = messagesOf(rest ?? e.text)
      const prompt = (parts ? parts.join('\n\n') : (rest ?? e.text)) || world.seeds.get(e.agentId)
      world.seeds.delete(e.agentId)
      if (prompt) world.turns.set(e.turnId, { prompt, ...(parts && parts.length > 1 ? { parts } : {}) })
    }
    return next(e)
  })

  // No model reads a fleet agent's conversation, only the screen, and the harness keeps its own context.
  // Claude Code still refuses a step once the conversation passes its window, and its summarizer cannot
  // run on the harness's model: so fleet drops the old rows itself. Skipping would leave the step refused.
  on('session.compact', async ($, e, next) => {
    if (e.agentId === undefined || !(await adapterOf(world, $, e.agentId))) return next(e)
    if (e.trigger === 'precompute') return { skip: 'fleet compacts without a summary.' }
    // From an assistant message, so no tool result is kept without its call.
    const from = e.messages.findIndex((m, i) => i >= e.messages.length - KEPT && m.role === 'assistant')
    const note = { role: 'user' as const, text: DROPPED, toolUses: [] }
    return { messages: from === -1 ? [note] : [note, ...e.messages.slice(from)] }
  })

  // A /model switch to a gateway model must not keep a window sized for fleet's agents.
  on('classic.PostModelSwitch', async ($, e, next) => {
    const done = await next(e)
    await sizeWindow($, e.to_model).catch(() => undefined)
    return done
  })

  on('turn.complete', async (_, e, next) => {
    world.turns.delete(e.turnId)
    world.turnTerms.delete(e.turnId)
    for (const [agentId, job] of world.jobs) if (job.turnId === e.turnId) endJob(world, agentId)
    return next(e)
  })

  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => sendMessage(world, $, e, next))

  // The matcher's type names only built-in tools; an MCP tool's full name is accepted at run time.
  on('tool.call', { tool: STEP as 'Bash' }, (_, e, next) => answerCall(world, e.tool_use_id, next.signal)).catch(() => ({
    deny: 'fleet could not report this harness tool call.',
  }))

  on('ui.render', { component: 'ToolUse' }, (_, e, next) => (e.props.tool === world.tool ? drawCall(e.props) : next(e)))
  // Claude Code decides which calls fold; fleet only counts them, and only a run of its own calls alone.
  on('ui.render', { component: 'ToolGroup' }, (_, e, next) =>
    !e.props.isExpanded && e.props.isCallsOnly === true && e.props.calls.every((call) => call.tool === world.tool)
      ? drawGroup(e.props)
      : next(e),
  )
  // The row shows the output already, all of it when expanded.
  on('ui.render', { component: 'ToolResult' }, (_, e, next) => (e.props.tool === world.tool ? { type: 'Box', children: [] } : next(e)))
  // A running fleet agent's row in the agent list names its harness, model, task and latest step beside
  // its name; the engine keeps its own columns. Every other agent's row is the engine's.
  on('ui.render', { component: 'AgentRow' }, (_, e, next) => {
    const label = world.rows.get(e.props.id)
    return label ? next({ ...e, props: { ...e.props, label } }) : next(e)
  })

  on('turn.step', async function* ($, e, next) {
    return yield* turnStep(world, $, e, next)
  }).catch(async function* ($, e, next) {
    // A fleet step that throws would otherwise be skipped, and the request would go to the model with the
    // harness's model id. End the fleet turn with an explicit failure instead.
    // From memory: turnStep's adapterOf loaded the record before anything that can throw.
    const agentId = e.agentId
    const record = agentId === undefined ? undefined : world.records.get(agentId)
    const adapter = record === undefined ? undefined : world.adapters.get(record.harness)
    if (agentId === undefined || !record || !adapter) return yield* next(e)
    const why = next.error.message ? `${next.error.kind}: ${next.error.message}` : next.error.kind
    $.ui.log(`fleet's step for ${adapter.name} failed (${why})`)
    endJob(world, agentId)
    const report = `The ${adapter.name}${record.nested ? ' subagent' : ''} failed: fleet could not render its next step.`
    // A nested agent's later steps, here or in a new process, answer this rather than the cut-off; an answer it
    // already has is kept.
    if (record.nested && !record.report) await updateRecord(world, $, agentId, { report })
    return yield* respond(e, textChunks(report), report)
  })
}
