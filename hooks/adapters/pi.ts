import type { ExtensionAPI, JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { Choice } from '../../types'
import { cap, clip, compactionOutput, diffOf, diffRows, relative, tail } from '../acp/events'
import { isRecord } from '../acp/json'
import { type Adapter, isSize, type Norm } from '../adapter'
import { BUILT_IN_TOOLS } from '../gate'

// Each line must fail to compile. If pnpm-workspace.yaml drops the package a type lives
// in, the type silently stops checking anything and the line compiles: tsc then reports
// the unused @ts-expect-error, instead of passing misspelt fields.
type Of<K extends JsonAgentSessionEvent['type']> = Extract<JsonAgentSessionEvent, { type: K }>
type Reply = Extract<Of<'message_end'>['message'], { role: 'assistant' }>
export const typed = (e: {
  start: Of<'message_start'>
  end: Reply
  update: Of<'message_update'>
  tool: Of<'tool_execution_start'>
  api: ExtensionAPI
}) => [
  // @ts-expect-error a real message has no such field
  e.start.message.bogus,
  // @ts-expect-error a real Usage has no such field
  e.end.usage.bogus,
  // @ts-expect-error a real stop reason is a string
  e.end.stopReason.bogus,
  // @ts-expect-error a real update event has no such field
  e.update.assistantMessageEvent.bogus,
  // @ts-expect-error a real tool name is a string
  e.tool.toolName.bogus,
  // @ts-expect-error a real ExtensionAPI has no such member
  e.api.bogus,
]

const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

// pi runs with its built-in tools alone, no extension's and no MCP server's: fleet's gate
// (pi-extension/gate.ts) checks each bash, edit and write again as it starts, which it can do only for
// tools it builds itself, and decides per message which may run. The person's extensions still load (a
// model provider may come from one); their tools are not offered. The list is the gate's (hooks/gate.ts).
const TOOL_FLAGS = ['--tools', BUILT_IN_TOOLS.join(','), '--no-mcp']
// A run that starts from a read-only message also leaves out the project's trust-gated .pi resources
// (-na), whose extensions are code that runs at load. -e extensions, the gate among them, always load.
const READ_ONLY_START = ['-na']

// The flags that pick the run's session and model, its tools, and what loads at start.
const runFlags = (choice: Choice, agentId: string) => [
  '--session-id',
  `pi-${agentId}`,
  ...(choice.model ? ['--model', choice.model] : []),
  ...TOOL_FLAGS,
  ...(choice.tools === 'write' ? [] : READ_ONLY_START),
]

// pi's own words when an -e extension does not load; it then exits before any model call.
export const GATE_NOT_LOADED = /Failed to load extension "[^"\n]*gate\.ts"[^\n]*/

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    return isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : '')

// pi's own tools as ACP kinds, so their rows draw and fold as Codex's do; any other tool (an extension's,
// an MCP server's) is `other`, titled with its arguments.
const KINDS: Record<string, string> = {
  read: 'read',
  edit: 'edit',
  write: 'edit',
  bash: 'execute',
  grep: 'search',
  find: 'search',
  ls: 'search',
}

function titleOf(tool: string, args: Record<string, unknown>): string {
  const path = text(args.path)
  switch (tool) {
    case 'read':
      return `Read ${path}`
    case 'edit':
      return `Edit ${path}`
    case 'write':
      return `Write ${path}`
    case 'bash':
      return text(args.command)
    case 'grep':
    case 'find':
      return [tool, text(args.pattern), path].filter(Boolean).join(' ')
    case 'ls':
      return ['ls', path].filter(Boolean).join(' ')
    default:
      return `${tool}: ${JSON.stringify(args)}`
  }
}

// What a finished tool returned: an edit as its changed lines (from the unified patch pi reports), a write
// as the lines it wrote, anything else as its text content. A command keeps the end of a long output, where
// an error usually is and where pi names a nonzero exit code. A failed write is its error: its lines never landed.
function outputOf(tool: string, args: Record<string, unknown>, result: unknown, failed: boolean, cwd: string): string {
  const r = isRecord(result) ? result : {}
  const path = relative(text(args.path), cwd)
  const patch = isRecord(r.details) ? text(r.details.patch) : ''
  const lines = patch.split('\n')
  // One file's patch: its ---/+++ header ends where the first hunk starts. A patch with no hunk falls
  // through to the text, which says what happened.
  const first = lines.findIndex((l) => l.startsWith('@@'))
  if (tool === 'edit' && first >= 0) {
    const hunks = lines.slice(first)
    return diffRows(
      path,
      hunks.filter((l) => l.startsWith('-') || l.startsWith('+')).map((l) => `${l[0]} ${l.slice(1)}`),
    )
  }
  if (tool === 'write' && !failed && typeof args.content === 'string') return diffOf(path, '', args.content)
  const said = (Array.isArray(r.content) ? r.content : []).flatMap((c) => (isRecord(c) && c.type === 'text' ? [text(c.text)] : []))
  const output = said.join('\n').trim()
  return tool === 'bash' ? tail(output, 2000) : cap(output, 2000)
}

// The last stderr line pi prints when the chosen model's provider has no credential.
export const NO_CREDENTIAL = /^No API key found for (\S+?)\.?$/m

export const pi = {
  name: 'pi',
  bin: 'pi',
  usageReports: 'each-call',
  about:
    "pi CLI agent: any provider's model that pi offers; each message read-only unless that message says `tools: write`, then pi's own tools edit files and run commands as you for that message, with no sandbox and no questions.",
  // A table under a header row: provider, model, then its limits.
  catalogue: {
    argv: ['pi', '--list-models'],
    ids: (stdout: string) =>
      stdout
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((cells): cells is [string, string, ...string[]] => cells.length >= 2)
        .map(([provider, model]) => `${provider}/${model}`),
    // A row whose context or max-out cell is not a size gives none.
    sizes: (stdout: string) =>
      Object.fromEntries(
        stdout
          .split('\n')
          .slice(1)
          .map((line) => line.trim().split(/\s+/))
          .flatMap(([provider, model, context, output]) =>
            isSize(context) && isSize(output) ? [[`${provider}/${model}`, { context, output }] as const] : [],
          ),
      ),
  },
  tools: {
    read: "fleet's gate lets pi run only read, grep, find and ls: it cannot edit files or run commands.",
    write:
      "fleet's gate lets pi run its built-in read, bash, edit, write, grep, find and ls as you, with no sandbox and no questions, until the next message; under fleet pi has no extension or MCP tools.",
  },
  // pi has no sandbox and never asks: nothing but its tool list keeps a run to the project, so a message
  // edits or runs commands only when it says `tools: write` itself; the next one is read-only again.
  toolsPerMessage: 'read',
  thinking: THINKING,
  // pi's own command, with fleet's gate extension, which also delivers the inbox: nothing to install.
  relay: {},
  start: ({ choice, prompt, agentId, root, inbox, gate }) => {
    // Never without the gate: pi has all its tools, and nothing else holds a message to read-only.
    if (gate === undefined) throw new Error("pi runs only under fleet's gate, and this run has none")
    return {
      argv: [
        'pi',
        '-p',
        '--mode',
        'json',
        // The gate also reads the inbox: a message takes effect in it before pi queues it.
        '-e',
        `${root}/pi-extension/gate.ts`,
        ...runFlags(choice, agentId),
        ...(choice.thinking ? ['--thinking', choice.thinking] : []),
      ],
      env: { PI_INBOX: inbox ?? '', FLEET_PI_GATE: gate },
      input: prompt,
    }
  },
  events: () => {
    let cwd = ''
    // A call's arguments, for its output when it ends: a write's content is only in them.
    const args = new Map<string, Record<string, unknown>>()
    let compactions = 0
    return (line): Norm[] => {
      const raw = parse(line)
      // The session header, which is not one of pi's typed events, names the working folder.
      if (raw?.type === 'session' && typeof raw.cwd === 'string') cwd = raw.cwd.replace(/\/+$/, '')
      // The type is pi's promise about its output, not a check of it: fields stay optional-chained.
      const e = raw as JsonAgentSessionEvent | undefined
      switch (e?.type) {
        case 'message_start':
          if (e.message?.role !== 'assistant') return []
          return [{ k: 'message' }, { k: 'model', name: `${e.message.provider}/${e.message.model}` }]
        case 'message_end': {
          if (e.message?.role === 'user') return [{ k: 'steered' }]
          if (e.message?.role !== 'assistant') return []
          const u = e.message.usage
          const usage = { input: u?.input ?? 0, cacheRead: u?.cacheRead ?? 0, cacheWrite: u?.cacheWrite ?? 0, output: u?.output ?? 0 }
          return e.message.stopReason === 'error'
            ? [
                { k: 'usage', usage },
                { k: 'error', message: e.message.errorMessage ?? 'unknown error' },
              ]
            : [{ k: 'usage', usage }]
        }
        case 'message_update': {
          const d = e.assistantMessageEvent
          if (d?.type === 'text_delta' && typeof d.delta === 'string') return [{ k: 'text', t: d.delta }]
          if (d?.type === 'thinking_delta' && typeof d.delta === 'string') return [{ k: 'thinking', t: d.delta }]
          return []
        }
        case 'tool_execution_start': {
          const given = isRecord(e.args) ? e.args : {}
          const tool = text(e.toolName)
          // A call with no id cannot be matched to its end: it stays a text line.
          if (typeof e.toolCallId !== 'string') return [{ k: 'tool', t: `\n▸ ${clip(`${tool}: ${JSON.stringify(given)}`)}\n` }]
          args.set(e.toolCallId, given)
          const path = text(given.path)
          // Only an absolute path links to its file.
          const absolute = path.startsWith('/') ? path : path && cwd ? `${cwd}/${path}` : ''
          return [
            {
              k: 'call',
              id: e.toolCallId,
              kind: KINDS[tool] ?? 'other',
              title: clip(relative(titleOf(tool, given), cwd)),
              ...(absolute ? { path: absolute } : {}),
            },
          ]
        }
        // pi compacts its own context: a row, as Claude Code shows its own compaction.
        case 'compaction_start':
          compactions += 1
          return [{ k: 'call', id: `pi-compaction-${compactions}`, kind: 'compact', title: 'conversation' }]
        case 'compaction_end': {
          const r = e.result
          const why = e.reason === 'threshold' ? undefined : e.reason
          const output = r
            ? compactionOutput({ before: r.tokensBefore, after: r.estimatedTokensAfter, why, summary: r.summary })
            : e.errorMessage || (e.aborted ? 'Stopped.' : 'pi could not compact.')
          return [{ k: 'called', id: `pi-compaction-${compactions}`, output, failed: r === undefined }]
        }
        case 'tool_execution_end': {
          if (typeof e.toolCallId !== 'string') return []
          const given = args.get(e.toolCallId) ?? {}
          args.delete(e.toolCallId)
          const failed = e.isError === true
          return [{ k: 'called', id: e.toolCallId, output: outputOf(text(e.toolName), given, e.result, failed, cwd), failed }]
        }
        default:
          return []
      }
    }
  },
  failure: (exit, stderr) => {
    const gateError = exit.code === 0 ? undefined : GATE_NOT_LOADED.exec(stderr)?.[0]
    if (gateError)
      return {
        message: `pi did not run: fleet's gate, which holds each pi message to read-only unless it says tools: write, did not load (${gateError.trim()}). Reinstall or update the fleet plugin, then send the task again.`,
      }
    const provider = exit.code === 0 ? undefined : NO_CREDENTIAL.exec(stderr.trim())?.[1]
    return provider
      ? {
          message: `pi has no credential for ${provider}, so the model did not run. Add ${provider}'s API key to the environment Claude Code runs in, or sign in with /login inside pi, or pick a model on another provider with a \`model:\` line.`,
        }
      : undefined
  },
} as const satisfies Adapter
