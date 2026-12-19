import type { TurnStepChunk, TurnUsage } from 'claude-code'
import type { Adapter, Usage } from './adapter'
import type { Inbox } from './steer'
import { undeliveredNotice } from './steer'
import { answeredBy, type StepWriter } from './writer'

export type Totals = { -readonly [K in keyof Usage]: Usage[K] }
export type Finished = { signed: string; usage: TurnUsage | null; chunks: TurnStepChunk[] }
// What a run did, as its harness's tool calls show it: the files it changed, by path; the commands it ran,
// by their titles; and how many URLs it fetched. tokens and modelCalls: what its model calls used, summed,
// for a harness whose usage events count each call.
export type Activity = {
  readonly changed: Set<string>
  readonly approvedMcp: string[]
  readonly commands: string[]
  fetched: number
  readonly tokens: Totals
  modelCalls: number
}

export const noActivity = (): Activity => ({
  changed: new Set(),
  approvedMcp: [],
  commands: [],
  fetched: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  modelCalls: 0,
})

const FILES_SHOWN = 8
const COMMANDS_SHOWN = 5
const COMMAND_CHARS = 60
const ACTIVITY_CHARS = 800

// A file's name, or its whole path when another changed file has the same name.
function namesOf(paths: readonly string[]): string[] {
  const base = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path
  const counts = new Map<string, number>()
  for (const path of paths) counts.set(base(path), (counts.get(base(path)) ?? 0) + 1)
  return paths.map((path) => ((counts.get(base(path)) ?? 0) > 1 ? path : base(path)))
}

function listed(items: readonly string[], shown: number): string {
  const head = items.slice(0, shown).join(', ')
  return items.length > shown ? `${head}, … ${items.length - shown} more` : head
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

// One line, at most ACTIVITY_CHARS long; nothing when the run changed, ran and fetched nothing.
export function activityText(did: Activity): string {
  const parts: string[] = []
  const changed = [...did.changed]
  if (changed.length > 0) parts.push(`changed ${plural(changed.length, 'file', 'files')} (${listed(namesOf(changed), FILES_SHOWN)})`)
  if (did.commands.length > 0) {
    const commands = did.commands.map((c) => {
      const line = c.replace(/\s+/g, ' ').trim()
      return line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS - 1)}…` : line
    })
    parts.push(`ran ${plural(commands.length, 'command', 'commands')} (${listed(commands, COMMANDS_SHOWN)})`)
  }
  if (did.fetched > 0) parts.push(`fetched ${plural(did.fetched, 'URL', 'URLs')}`)
  if (parts.length === 0) return ''
  const line = `Worker activity: ${parts.join('; ')}.`
  return line.length > ACTIVITY_CHARS ? `${line.slice(0, ACTIVITY_CHARS - 1)}…` : line
}

// One model call's own usage, added to the turn's sum.
export function countModelCall(did: Activity, usage: Usage): void {
  for (const key of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) did.tokens[key] += usage[key]
  did.modelCalls += 1
}

const count = (n: number) => n.toLocaleString('en-US')

// One line of what the run's model calls used; nothing when no call was counted.
export function tokensText(did: Activity): string {
  if (did.modelCalls === 0) return ''
  const t = did.tokens
  const cached = t.cacheRead > 0 ? ` (${count(t.cacheRead)} cached)` : ''
  const calls = `${count(did.modelCalls)} ${did.modelCalls === 1 ? 'model call' : 'model calls'}`
  return `Worker tokens: ${count(t.input + t.cacheRead + t.cacheWrite)} in${cached}, ${count(t.output)} out, over ${calls}.`
}

export function finish(args: {
  readonly adapter: Adapter
  readonly notices: readonly string[]
  readonly stopped: 'limit' | undefined
  readonly timeoutMinutes: number
  readonly report: string
  readonly answeredBy: string
  readonly failure: string
  readonly steered: number
  readonly inbox: Inbox | undefined
  readonly denied: readonly string[] // the permission requests refused during the run, as requestOf names them
  readonly did: Activity
  readonly total: Totals
  readonly writer: StepWriter // the run's: an answer said before its last step-ending chunk is said again
}): Finished {
  const name = args.adapter.name
  const chunks: TurnStepChunk[] = []
  let report = args.report
  const say = (t: string) => chunks.push(args.writer.say(t))
  if (!args.writer.spoke && !args.failure && report.trim()) say(report.trim())
  if (args.stopped === 'limit') {
    const partial = report.trim()
    const notice = `${name} ran past ${args.timeoutMinutes} minutes and was stopped.`
    report = partial ? `${partial}\n\n${notice}` : notice
    say(partial ? `\n\n${notice}` : notice)
  }
  if (args.failure) {
    report = args.failure
    say(`\n${args.failure}`)
  }
  // What fleet could not guarantee about the run, such as its processes' cleanup: said whether the run
  // answered or failed, as a failed run is when it matters most.
  if (args.notices.length > 0) {
    // Once each: the runs an interrupt restarts share the turn's notices.
    const said = [...new Set(args.notices)].join('\n')
    report = `${report.trim()}\n\n${said}`
    say(`\n\n${said}`)
  }
  const undelivered = undeliveredNotice(args.inbox, args.steered, name)
  if (undelivered) {
    const partial = report.trim()
    report = partial ? `${partial}\n\n${undelivered}` : undelivered
    say(`\n\n${undelivered}`)
  }
  if (args.denied.length > 0) {
    const refused = `${name} was denied permission to:\n${args.denied.map((request) => `- ${request}`).join('\n')}`
    const partial = report.trim()
    report = partial ? `${partial}\n\n${refused}` : refused
    say(`\n\n${refused}`)
  }
  if (args.did.approvedMcp.length) {
    const approved = `fleet automatically approved these MCP calls:\n${args.did.approvedMcp.map((name) => `- ${name}`).join('\n')}`
    report = report.trim() ? `${report.trim()}\n\n${approved}` : approved
    say(`\n\n${approved}`)
  }
  const activity = activityText(args.did)
  if (activity) {
    const partial = report.trim()
    report = partial ? `${partial}\n\n${activity}` : activity
    say(`\n\n${activity}`)
  }
  const tokens = args.adapter.usageReports === 'each-call' ? tokensText(args.did) : ''
  if (tokens) {
    const partial = report.trim()
    report = partial ? `${partial}\n\n${tokens}` : tokens
    say(`\n\n${tokens}`)
  }
  const named = args.failure ? '' : args.answeredBy
  const usage: TurnUsage | null = named
    ? {
        model: named,
        input_tokens: args.total.input,
        output_tokens: args.total.output,
        cache_read_input_tokens: args.total.cacheRead,
        cache_creation_input_tokens: args.total.cacheWrite,
      }
    : null
  const answer = report.trim()
  // A genuine answer is always signed; an unknown model is said, never guessed.
  const signedBy = args.stopped === undefined && !args.failure
  const by = named === '' ? 'model not reported' : named
  const line = `\n\n${answeredBy(name, by)}`
  const signed = signedBy ? `${answer}${line}` : answer
  if (signedBy) say(line)
  return { signed, usage, chunks }
}
