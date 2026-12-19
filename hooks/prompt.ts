import { MCP_GRANT } from './acp/mcp'
import {
  type HelpAdapter,
  type ModelSize,
  type ModelSizes,
  type PromptAdapter,
  readOnlyByDefault,
  type TierAdapter,
  toolModes,
} from './adapter'
import type { NamedModels } from './model-file'
import { retiredIds } from './retired'

// A model never starts with '-': passed as its own argument, it would read as a flag.
// A brief, folder or writable value is a path with no whitespace: it is not quoted.
const VALUE = {
  model: /^[A-Za-z0-9_.:/*~@+][A-Za-z0-9_.:/*~@+-]*$/,
  tools: /^[A-Za-z0-9_*+,:.-]+$/,
  thinking: /^\S+$/,
  brief: /^\S+$/,
  folder: /^\S+$/,
  writable: /^\S+$/,
  'allow-mcp': MCP_GRANT,
}
type PromptKey = keyof typeof VALUE
const PATH_KEYS = ['brief', 'folder', 'writable']
const KEYS = 'model, tools, thinking, brief, folder, writable and allow-mcp'
const NEUTRAL_LINE = /^(model|tools|thinking|brief|folder|writable|allow-mcp):[ \t]*(.*?)[ \t]*$/
const ALIAS_LINE = /^([A-Za-z]+)-([A-Za-z]+|allow-mcp):[ \t]*(.*?)[ \t]*$/
// An absolute path: from the root, or from a Windows drive (C:/briefs/a.md, C:\briefs\a.md). A drive
// path is absolute only on Windows; briefOf in turn.ts, which knows the platform, refuses it elsewhere.
const DRIVE = /^[A-Za-z]:[\\/]/
export const isDrivePath = (path: string) => DRIVE.test(path)
export const isAbsolutePath = (path: string) => path.startsWith('/') || isDrivePath(path)
const HELP_LINE = /^([A-Za-z]+)-help[ \t]*$/i

export type PromptSpec = {
  prompt: string
  model?: string
  tools?: string
  thinking?: string
  brief?: string // an absolute path whose text goes before this message's prompt; never kept for follow-ups
  folder?: string // an absolute path: the folder the harness works in, kept for follow-ups
  writable?: string[] // absolute paths the harness may also write, for this message only; one per line
  allowMcp?: string[] // per-message server/tool grants, never part of Choice
  help?: boolean
  error?: string
}

export const isModel = (value: string) => VALUE.model.test(value)

const tierWords = (adapter: TierAdapter) => Object.keys(adapter.tiers?.about ?? {})
const tierText = (adapter: TierAdapter) =>
  Object.entries(adapter.tiers?.about ?? {})
    .map(([tier, about]) => `${tier} (${about})`)
    .join(', ')

// A name from the model file gives its model, resolved as below, and its thinking level. A tier word
// names the first listed model of that tier, the newest by the harness's own order; any other value is
// a model id, passed on as asked.
export function modelOf(
  adapter: TierAdapter,
  asked: string,
  models: readonly string[],
  named?: NamedModels,
): { model: string; thinking?: string } | { error: string } {
  const entry = named && Object.hasOwn(named.models, asked) ? named.models[asked] : undefined
  if (entry === undefined) return tierModel(adapter, asked, models)
  const resolved = tierModel(adapter, entry.model, models)
  return 'error' in resolved || entry.thinking === undefined ? resolved : { ...resolved, thinking: entry.thinking }
}

function tierModel(adapter: TierAdapter, asked: string, models: readonly string[]): { model: string } | { error: string } {
  const tiers = adapter.tiers
  if (tiers === undefined || !tierWords(adapter).includes(asked)) return { model: asked }
  const found = models.find((id) => tiers.belongs(id, asked))
  if (found !== undefined) return { model: found }
  const listed = models.length > 0 ? `${adapter.name} lists ${models.join(', ')}` : `fleet has not read ${adapter.name}'s model list yet`
  return {
    error: `No listed ${adapter.name} model belongs to the ${asked} tier, so this message did not run: ${listed}. Name a model id instead.`,
  }
}

// The default tier's newest listed model; none listed leaves the harness's own default.
export function defaultModel(adapter: TierAdapter, models: readonly string[]): string | undefined {
  const tiers = adapter.tiers
  const tier = tiers?.default
  return tier === undefined ? undefined : models.find((id) => tiers?.belongs(id, tier))
}

// The largest brief file a brief line may name, in bytes.
export const BRIEF_BYTES = 65_536

// A harness may list hundreds: the help names the first, and the harness's own command finds the rest.
const LISTED = 30

function helpName(line: string, adapter: Pick<PromptAdapter, 'name'>): boolean {
  const name = HELP_LINE.exec(line)?.[1]?.toLowerCase()
  return name === 'fleet' || name === adapter.name.toLowerCase()
}

function isHeader(line: string, adapter: Pick<PromptAdapter, 'name'>): boolean {
  if (helpName(line, adapter)) return true
  if (NEUTRAL_LINE.test(line)) return true
  return ALIAS_LINE.exec(line)?.[1] === adapter.name
}

// Check even malformed permission lines, but never interpret a line in the task body as an option.
export function hasPermissionLine(text: string, name: string): boolean {
  for (const line of text.trimStart().split(/\r?\n/)) {
    if (!isHeader(line, { name })) break
    const key = NEUTRAL_LINE.exec(line)?.[1] ?? ALIAS_LINE.exec(line)?.[2]?.toLowerCase()
    if (key === 'folder' || key === 'writable' || key === 'allow-mcp') return true
  }
  return false
}

export function promptOf(text: string, adapter: PromptAdapter): PromptSpec {
  // A Windows prompt can end its lines with CRLF, or mix them: an option line ends at either.
  const lines = text.trimStart().split(/\r?\n/)
  let end = 0
  while (end < lines.length && isHeader(lines[end] ?? '', adapter)) end += 1
  if (end === 0) return { prompt: text }

  const asked: Omit<PromptSpec, 'prompt' | 'error' | 'help'> = {}
  let help = false
  for (const line of lines.slice(0, end)) {
    if (helpName(line, adapter)) {
      help = true
      continue
    }
    const neutral = NEUTRAL_LINE.exec(line)
    const alias = ALIAS_LINE.exec(line)
    const key = (neutral?.[1] ?? alias?.[2] ?? '').toLowerCase()
    const value = neutral?.[2] ?? alias?.[3] ?? ''
    const label = neutral ? key : `${adapter.name}-${key}`
    const bad = (why: string) => ({ prompt: text, error: `Invalid ${adapter.name} prompt line ${JSON.stringify(line)}: ${why}` })
    if (!(key in VALUE))
      return bad(`unknown key; known keys are ${KEYS} (or the same with ${adapter.name}- before them, such as ${adapter.name}-model).`)
    if (key === 'allow-mcp') {
      if (!MCP_GRANT.test(value))
        return bad(
          'No tool was granted. Use one server/tool per line with letters, digits, _, . or -. Only a nonempty server prefix can end in *, as in tavily*/tavily_search.',
        )
      asked.allowMcp ??= []
      asked.allowMcp.push(value)
      continue
    }
    if (!VALUE[key as PromptKey].test(value))
      return bad(PATH_KEYS.includes(key) ? 'expected one absolute path with no spaces.' : 'expected one whitespace-free value.')
    if (PATH_KEYS.includes(key) && !isAbsolutePath(value))
      return bad(`${label} must be an absolute path, starting with / or, on Windows, a drive such as C:/.`)
    if (key === 'thinking') {
      if (adapter.thinking.length === 0) return bad(`${label} is not supported: ${adapter.name} takes no thinking level.`)
      if (!adapter.thinking.includes(value))
        return bad(`${label} must be one of ${adapter.thinking.join(', ')}; got ${JSON.stringify(value)}.`)
      asked.thinking ??= value
    } else if (key === 'tools') {
      if (!toolModes(adapter).includes(value))
        return bad(`${label} must be one of ${toolModes(adapter).join(', ')}; got ${JSON.stringify(value)}.`)
      asked.tools ??= value
    } else if (key === 'brief') {
      asked.brief ??= value
    } else if (key === 'folder') {
      asked.folder ??= value
    } else if (key === 'writable') {
      // One folder per line, each line adding one.
      asked.writable = [...(asked.writable ?? []), value]
    } else {
      asked.model ??= value
    }
  }
  const prompt = lines.slice(end).join('\n').trim()
  return help ? { prompt, help } : { prompt, ...asked }
}

// models: the harness's own list, best or default first; empty until fleet has read it once.
// The model file's names, each with what it is for, or its model when the file says nothing.
// sizes: the limits the harness's list gives, by model id. A name whose model that list has, whole, shows
// them first; any other name shows none.
const namedText = (named: NamedModels, sizes: ModelSizes = {}) =>
  Object.entries(named.models)
    .map(([name, entry]) => {
      const size = Object.hasOwn(sizes, entry.model) ? sizes[entry.model] : undefined
      return `${name} (${size ? `${sizeText(size)}; ` : ''}${entry.about ?? entry.model})`
    })
    .join(', ')
// Rounded down, so a brief sized to it fits: a whole number from 10 up (65.5K is 65K), one decimal below (1.5M).
const rounded = (size: string) => {
  const [, number = '', unit = ''] = /^([\d.]+)(.*)$/.exec(size) ?? []
  const value = Number(number)
  return `${value >= 10 ? Math.floor(value) : Math.floor(value * 10) / 10}${unit}`
}
const sizeText = (size: ModelSize) => `${rounded(size.context)} context, ${rounded(size.output)} output`
const hasNames = (named: NamedModels | undefined): named is NamedModels => named !== undefined && Object.keys(named.models).length > 0

export function helpOf(adapter: HelpAdapter, models: readonly string[], named?: NamedModels): string {
  const name = adapter.name
  const shown = models.slice(0, LISTED)
  const more = models.length > shown.length ? ` and ${models.length - shown.length} more` : ''
  const offered = shown.length > 0 ? ` ${name} offers ${shown.join(', ')}${more}.` : ''
  const lines = [
    `${name} prompt lines: put them at the top of the prompt, one per line, before the task. model and thinking hold for this agent's later messages until a new line replaces them; folder holds for all of them; brief, writable and allow-mcp hold for their own message only; ${
      readOnlyByDefault(adapter)
        ? 'tools holds for its own message only, a running steer or interrupt included, from the moment the message reaches the worker: one without tools: write stops every tool call that has not started'
        : "tools holds for this agent's later messages too"
    }.`,
    `model: <pattern>    passed to ${adapter.bin} as its model.${offered}`,
  ]
  if (hasNames(named))
    lines.push(`model: <name>       a model and thinking level from ~/.claude/agent-fleet/models.json: ${namedText(named)}.`)
  if (adapter.tiers) lines.push(`model: <tier>       the newest listed model of that tier: ${tierText(adapter)}.`)
  const noLine = readOnlyByDefault(adapter)
    ? `read-only, as tools: ${toolModes(adapter)[0]}. A tools line holds for its own message only, never a later one:`
    : 'everything the harness allows; read: read-only. It carries over:'
  lines.push(`tools: ${toolModes(adapter).join('|')}   no line: ${noLine}`)
  lines.push(...toolLines(adapter))
  if (adapter.thinking.length > 0)
    lines.push(`thinking: <level>   passed to ${name} as its thinking level: ${adapter.thinking.join(', ')}.`)
  else lines.push(`thinking:           refused: ${name} takes no thinking level.`)
  lines.push(
    `brief: <path>       an absolute path, with no spaces, to a text file of at most ${BRIEF_BYTES} bytes, put before this message's task; it does not carry over to follow-ups.`,
  )
  lines.push(
    `folder: <path>      an absolute path, with no spaces, to the folder ${name} works in. The first message fixes the folder even if it omits this line. Choose a path outside system temporary folders. fleet refuses paths inside Git metadata, nested repositories and incomplete checks.`,
  )
  lines.push(
    adapter.writableFolders
      ? 'writable: <path>    one absolute path with no spaces per line. Repeat on each follow-up or interrupt: that needs it. Ignored on read-only runs. With a folder or active writable line fleet denies sandbox escalations without a dialog. Read the diff and commit yourself.'
      : `writable:           ignored: ${name} has no sandbox, so with tools: write it can already write wherever your account can.`,
  )
  const tier = adapter.tiers?.default
  lines.push(
    adapter.mcpApprovals
      ? 'allow-mcp: <server>/<tool>    only for trusted read-only tools. Repeat per tool and per message. A trailing * matches a server prefix. fleet approves each matching call once without checking arguments. Read-only runs keep only matching servers.'
      : 'allow-mcp:          ignored because this worker runs without MCP.',
  )
  const fileDefault = named?.default ? `the model file's default, ${named.default}, then ` : ''
  lines.push(
    `Model precedence: a model line, then ${fileDefault}${tier ? `the newest listed ${tier} model, then ` : ''}${name}'s own default.`,
  )
  if (hasNames(named)) lines.push("A model line's name from the model file wins over a tier word, which wins over a model id.")
  lines.push('A message to a running agent reaches it at its next step; a message to an idle agent is a follow-up.')
  lines.push(
    'A message starting interrupt: stops the current step and runs at once. Send folder and allow-mcp options separately, never in a steer.',
  )
  if (adapter.writableFolders)
    lines.push('While extra folders are writable or MCP grants are active, use interrupt: or wait for a follow-up instead of steering.')
  lines.push(`A genuine answer ends with — answered by ${name}, <model>. Example:`)
  if (models[0]) lines.push(`model: ${models[0]}`)
  lines.push(`tools: ${toolModes(adapter)[0]}`)
  if (adapter.thinking.includes('high')) lines.push('thinking: high')
  lines.push('Review the error handling in src/api.')
  return lines.join('\n')
}

const toolLines = (adapter: PromptAdapter) => Object.entries(adapter.tools).map(([mode, about]) => `  tools: ${mode.padEnd(8)} ${about}`)

// The plugin's skill on briefing and checking a fleet agent: skills/guide/SKILL.md. Not named for
// delegation in general, so it never stands in for a person's own skill of that name.
export const GUIDE_SKILL = 'fleet:guide'

// How to pick a model line, for every harness: the description is what the orchestrator chooses from.
export const MODEL_RULE =
  ' Pick the model by the work: the most capable model offered for any work that needs judgement, reasoning, design or review; a lesser model only for clear, fully specified mechanical work; a specialised model when the task needs one.'

// The model file's names whose model the harness still lists; with no list read yet, every name.
function listedNames(adapter: TierAdapter, models: readonly string[], named: NamedModels | undefined): NamedModels | undefined {
  if (named === undefined) return undefined
  const kept = Object.entries(named.models).filter(([, entry]) => retiredIds(adapter, [entry.model], models).length === 0)
  if (kept.length === Object.keys(named.models).length) return named
  const listed = Object.fromEntries(kept)
  return { ...(named.default && Object.hasOwn(listed, named.default) ? { default: named.default } : {}), models: listed }
}

export function descriptionOf(adapter: HelpAdapter, models: readonly string[], given?: NamedModels, sizes?: ModelSizes): string {
  const named = listedNames(adapter, models, given)
  const tools = `\`tools: ${toolModes(adapter).join('|')}\``
  const top = models[0] ? [`\`model: ${models[0]}\``, tools] : [tools]
  if (adapter.thinking.length > 0) top.push('`thinking: high`')
  const steer = ' SendMessage steers it mid-run; one starting `interrupt:` stops its current step first.'
  const tiers = adapter.tiers
    ? ` A model line may give a tier instead, which picks the newest listed model of that tier; tiers are ${tierText(adapter)}.${adapter.tiers.default && !given?.default ? ` No model line: the newest listed ${adapter.tiers.default} model.` : ''}`
    : ''
  const names = hasNames(named)
    ? ` Named models from the model file: ${namedText(named, sizes)}.${named.default ? ` No model line: ${named.default}.` : ''}`
    : ''
  // Never a reason to pick fleet: the person asks for it by name.
  const when = ' Start one only when the person asks for fleet, fleet:codex or fleet:pi by name; never choose it for other work.'
  const skill = `${MODEL_RULE} Before starting the first fleet agent of a session, load the \`${GUIDE_SKILL}\` skill.`
  const noLine = readOnlyByDefault(adapter)
    ? `no tools line runs it read-only; \`tools: ${toolModes(adapter).at(-1)}\` lets it edit and run commands for that message only`
    : 'no tools line runs it writable'
  return `${adapter.about}${when}${skill} Top lines: ${top.join(' ')}; ${noLine}.${names}${tiers} \`fleet-help\` for more.${steer}`
}

// The offered models closest to one a harness refused, by shared name parts (deepseek, v4, free).
// The provider, before the first slash, never counts alone: every one of its models shares it.
export function nearestModels(asked: string, models: readonly string[], count = 3): string[] {
  const parts = (id: string) =>
    new Set(
      id
        .toLowerCase()
        .split(/[/\-_.:~@+\s]+/)
        .filter(Boolean),
    )
  const provider = (id: string) => (id.includes('/') ? id.slice(0, id.indexOf('/')).toLowerCase() : '')
  const want = parts(asked)
  return (
    models
      .filter((id) => id !== asked)
      .map((id) => {
        const have = parts(id)
        const shared = [...have].filter((p) => want.has(p))
        const named = shared.filter((p) => p !== provider(id)).length
        let prefix = 0
        while (prefix < id.length && id[prefix]?.toLowerCase() === asked[prefix]?.toLowerCase()) prefix += 1
        return { id, named, prefix, score: shared.length / new Set([...want, ...have]).size }
      })
      .filter((m) => m.named > 0)
      // Ties (gpt-6-lunar shares gpt and 6 with every gpt-6 model) go to the longest common start.
      .sort((a, b) => b.score - a.score || b.prefix - a.prefix)
      .slice(0, count)
      .map((m) => m.id)
  )
}
