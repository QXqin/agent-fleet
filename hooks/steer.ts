import type { EngineInterface, MatchedHook } from 'claude-code'
import { unhidden } from './acp/text'
import type { Ask, PromptAdapter } from './adapter'
import { type Gate, randomHex, writeMarker } from './gate'
import { privateFolder, sweep } from './private'
import { hasPermissionLine, promptOf } from './prompt'
import type { World } from './world'

// lines: what the inbox file holds. steers and interrupts: each message as it was sent, in order, for a
// run an interrupt restarts. interrupt: what the `interrupt:` messages asked for, joined; the harness aborts
// its step, and the core runs it next. gate: the running harness's gate (hooks/gate.ts), so a steer whose
// own tools line says write, outside plan mode, gets a marker and any other is read-only. writing: the
// inbox's writes in the order their messages came.
export type Inbox = {
  name: string
  path: string
  lines: string[]
  steers: string[]
  interrupts: string[]
  extra?: boolean // a queued steer would otherwise run with the previous prompt's permissions
  checkPermissions?: (text: string) => Promise<string | undefined>
  interrupt?: string
  gate?: Pick<Gate, 'key'> & { readonly plan: boolean; readonly adapter: PromptAdapter }
  writing?: Promise<void>
  closed?: true // its run has ended: nothing more is written to it, and a message is not delivered
}

const INTERRUPT = /^interrupt:[ \t]*/i

export const steerDelivered = (name: string) => `Delivered to the running ${name} agent; ${name} reads it at its next step.`
export const interruptDelivered = (name: string) =>
  `Interrupting the running ${name} agent: it stops its current step, then takes this message.`

// Inbox files a crash left: an inbox lives as long as its run, which a day outlasts.
const STALE_INBOX_MS = 24 * 60 * 60 * 1000

export async function openInbox(
  $: Pick<EngineInterface, 'env' | 'fs' | 'process' | 'session' | 'clock'>,
  name: string,
  agentId: string,
  inboxes: Map<string, Inbox>,
  extra = false,
): Promise<Inbox | undefined> {
  // Not $TMPDIR: on Linux it can be the shared /tmp, where another user could plant the
  // folder and write steers or a symlink (fs.write follows links). No usable home: no steering.
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
  if (!home) return undefined
  const dir = `${home}/.claude/agent-fleet/inbox`
  // A steer may carry a write marker: the folder is this user's alone. A folder that cannot be made so
  // still takes the run's messages, as before; the marker is spent at its first use either way.
  await privateFolder($, dir)
  await sweep($, dir, /\.jsonl$/, STALE_INBOX_MS)
  // A file of this run's own: a write the run before it left unfinished lands in that run's file.
  const inbox: Inbox = { name, extra, path: `${dir}/${name}-${agentId}-${randomHex(6)}.jsonl`, lines: [], steers: [], interrupts: [] }
  const opened = await $.fs.write(inbox.path, '').then(
    () => true,
    () => false,
  )
  if (!opened) return undefined
  inboxes.set(agentId, inbox)
  return inbox
}

// The run has ended: no message is taken any more, the ones on their way are written, then the file goes.
// Only this inbox leaves the map: a new run of the agent may have its own there already.
export async function closeInbox(
  $: Pick<EngineInterface, 'fs'>,
  inbox: Inbox,
  agentId: string,
  inboxes: Map<string, Inbox>,
): Promise<void> {
  inbox.closed = true
  if (inboxes.get(agentId) === inbox) inboxes.delete(agentId)
  await inbox.writing
  await Promise.resolve()
    .then(() => $.fs.remove(inbox.path))
    .catch(() => {})
}

// The steers the harness had not taken, as they were sent: an interrupt line is an object the harness
// acts on, never a message it reports.
export function undeliveredSteers(inbox: Inbox | undefined, steered: number): string[] {
  // The first user message the harness reports is the prompt; each later one is a steer it took.
  return (inbox?.steers ?? []).slice(Math.max(0, steered - 1))
}

export function undeliveredNotice(inbox: Inbox | undefined, steered: number, name: string): string | undefined {
  const steers = [...undeliveredSteers(inbox, steered), ...(inbox?.interrupt === undefined ? [] : [inbox.interrupt])]
  if (steers.length === 0) return undefined
  return `Not delivered before ${name} finished (send again as a follow-up):\n${steers.join('\n')}`
}

type SendHook = MatchedHook<'tool.call', { tool: 'SendMessage' }>

export async function sendMessage(w: World, $: Parameters<SendHook>[0], e: Parameters<SendHook>[1], next: Parameters<SendHook>[2]) {
  const to = typeof e.to === 'string' ? e.to : undefined
  const message = typeof e.message === 'string' ? e.message : undefined
  let inbox = to === undefined || message === undefined ? undefined : w.inboxes.get(to)
  if (inbox === undefined && to !== undefined) {
    const named = (await $.agent.list()).find((a) => a.name === to)
    inbox = named === undefined ? undefined : w.inboxes.get(named.id)
  }
  // An idle-notice subscription is the engine's to keep, so the call goes on to it; so does a message for an
  // agent whose run has ended, which the engine delivers as a follow-up.
  if (inbox === undefined || inbox.closed || message === undefined || e.notify_when_idle) return next(e)
  const interrupted = await steer($, inbox, message)
  if (typeof interrupted === 'string') return { result: { success: false, message: interrupted } }
  return { result: { success: true, message: interrupted ? interruptDelivered(inbox.name) : steerDelivered(inbox.name) } }
}

// A message for a running harness, into its inbox: a steer, or with `interrupt:` an interrupt, whose
// message runs next. True for an interrupt.
export async function steer($: Pick<EngineInterface, 'fs'>, inbox: Inbox, message: string): Promise<boolean | string> {
  if (inbox.closed) throw new Error('its run has ended')
  const asked = INTERRUPT.test(message) ? message.replace(INTERRUPT, '') : undefined
  const permissions = asked !== undefined && hasPermissionLine(asked, inbox.name)
  if (asked === undefined && (inbox.extra || hasPermissionLine(message, inbox.name)))
    return 'This steer was not delivered. A running agent cannot change or renew folder or MCP permissions. Send an interrupt: or a separate follow-up with the grants for that message.'
  if (asked !== undefined) {
    if (permissions) {
      if (!inbox.checkPermissions) return 'The permission check is unavailable. Send the message as a follow-up.'
      const error = await inbox.checkPermissions(asked)
      if (error) return error
      if (inbox.closed) return 'The run finished during the permission check. Send the message as a follow-up.'
    }
    inbox.interrupts.push(asked)
    inbox.interrupt = inbox.interrupt === undefined ? asked : `${inbox.interrupt}\n\n${asked}`
  } else inbox.steers.push(message)
  // One write at a time, in the order the messages came: a marker takes a moment to make.
  const done = (inbox.writing ?? Promise.resolve()).then(async () => {
    const gate = inbox.gate
    // An interrupt carries no marker: the harness stops, and the core runs it next under a new gate.
    const marked =
      asked === undefined && gate !== undefined && !gate.plan && promptOf(message, gate.adapter).tools === 'write'
        ? `${await writeMarker(gate)}\n${message}`
        : message
    // Taken before the write: a typed message and a SendMessage at once would otherwise drop one another.
    if (inbox.closed) return
    inbox.lines = [
      ...inbox.lines,
      JSON.stringify(asked === undefined ? marked : { interrupt: asked, ...(permissions ? { restart: true } : {}) }),
    ]
    await $.fs.write(inbox.path, inbox.lines.map((line) => `${line}\n`).join(''))
  })
  inbox.writing = done.catch(() => undefined)
  await done
  return asked !== undefined
}

// What the person typed into an agent's view while it ran, from the attachment Claude Code delivers at
// the agent's next step ("The user sent a new message while you were working: ..."); '' when the framing
// is not that one, never a guess: other deliveries share the attachment.
export function typed(content: readonly unknown[]): string {
  const text = content
    .map((block) =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : '',
    )
    .join('')
  return (
    /^<system-reminder>\nThe user sent a new message while you were working:\n([\s\S]*?)\n\nThis is how Claude Code/
      .exec(text)?.[1]
      ?.trim() ?? ''
  )
}

const VERB: Record<string, string> = { execute: 'run', edit: 'edit', delete: 'delete', move: 'move', fetch: 'fetch', read: 'read' }
// The whole command, as it will run: line breaks shown, never clipped, and control, bidirectional and
// zero-width characters dropped, so what the dialog shows cannot be disguised.
const shown = (text: string) => unhidden(text.replace(/\r?\n/g, ' ⏎ ')).trim()

// What a permission request would do, as the dialog and the answer name it: run `ls`, edit a.ts.
export function requestOf(ask: Ask): string {
  const what = shown(ask.command ?? ask.title) || 'a tool'
  return `${VERB[ask.kind] ?? 'use'} ${ask.command ? `\`${what}\`` : what}`
}

// A harness waiting on the person's permission: notify them, ask in Claude Code's own dialog with the
// harness's own option names, and write the chosen option to the inbox. answered hears whether it was allowed. A dismissed dialog, a -p run
// (no one to ask), free text or an AFK auto-resolve is a deny. An answer that arrives after its run
// ended writes nothing: that inbox is no longer the live one.
export async function answerAsk(
  $: Pick<EngineInterface, 'ui' | 'fs'>,
  inboxes: Map<string, Inbox>,
  agentId: string,
  inbox: Inbox | undefined,
  ask: Ask,
  name: string,
  answered: (allowed: boolean) => void,
): Promise<void> {
  if (inbox === undefined) return
  // Only this once: an "always" option can amend the harness's own rules, which outlive fleet's run.
  const allow = ask.options.filter((o) => o.kind === 'allow_once')
  const deny = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind === 'reject_always')
  const choices = new Map<string, string | null>()
  for (const option of [...allow.slice(0, 1), ...(deny ? [deny] : [])]) {
    const label = shown(option.name) || option.kind
    if (!choices.has(label)) choices.set(label, option.optionId)
  }
  if (choices.size < 2) choices.set('Deny', deny?.optionId ?? null)
  const question = `${name} wants to ${requestOf(ask)}. Allow it?`
  void $.ui.notify(`${name} needs your answer`).catch(() => {})
  const picked = await $.ui.ask(question, [...choices.keys()]).catch(() => undefined)
  const optionId = picked !== undefined && choices.has(picked) ? (choices.get(picked) ?? null) : (deny?.optionId ?? null)
  if (inboxes.get(agentId) !== inbox) return
  answered(allow.some((o) => o.optionId === optionId))
  await writeAnswer($, inbox, ask, optionId)
}

// A question the adapter allows without asking: its allow-once option, straight to the inbox.
// Refuses a question without asking the person: its deny option, else none.
export async function refuseUnasked($: Pick<EngineInterface, 'fs'>, inbox: Inbox, ask: Ask): Promise<void> {
  const deny = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind === 'reject_always')
  await writeAnswer($, inbox, ask, deny?.optionId ?? null)
}

export async function allowUnasked($: Pick<EngineInterface, 'fs'>, inbox: Inbox, ask: Ask): Promise<void> {
  await writeAnswer($, inbox, ask, ask.options.find((o) => o.kind === 'allow_once')?.optionId ?? null)
}

async function writeAnswer($: Pick<EngineInterface, 'fs'>, inbox: Inbox, ask: Ask, optionId: string | null): Promise<void> {
  // In turn with the steers, and never into the inbox of a run that has ended.
  const done = (inbox.writing ?? Promise.resolve()).then(async () => {
    if (inbox.closed) return
    inbox.lines = [...inbox.lines, JSON.stringify({ answer: ask.id, optionId })]
    await $.fs.write(inbox.path, inbox.lines.map((line) => `${line}\n`).join(''))
  })
  inbox.writing = done.catch(() => undefined)
  await done.catch(() => {})
}
