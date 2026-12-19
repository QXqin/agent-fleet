import type { ModelReasoningEffort } from '@openai/codex-sdk'
import type { Choice } from '../../types'
import { relayEvents, sessionLost } from '../acp/events'
import { isRecord } from '../acp/json'
import { matchesMcp } from '../acp/mcp'
import { type AcpMode, type AcpSpec, acpMode, acpStart } from '../acp/spec'
import type { Adapter, Mode } from '../adapter'
import { plainGitWrite } from './git-writes'

const THINKING = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const satisfies readonly ModelReasoningEffort[]
// Fails the type check when the SDK adds an effort level this list lacks.
export const everyEffort: [Exclude<ModelReasoningEffort, (typeof THINKING)[number]>] extends [never] ? true : never = true

// Read-only is the one mode fleet defends. Otherwise codex works in its workspace sandbox and asks before
// going past it, as codex exec did; the question reaches the person, except in bypass and dontAsk, where
// the relay denies it without asking. Bypass is the person's leave for Claude's own tools: it never lets
// another model's harness out of its sandbox, so codex keeps the project folder and nothing past it.
// Never codex-acp's own default, auto review: its reviewer approved a network escalation itself, and
// nobody was asked (reproduced).
export const CODEX: AcpSpec = {
  name: 'codex',
  // Replaced by the installed codex-acp at each run.
  command: ['codex-acp'],
  // The person's own Codex, not the copy codex-acp bundles.
  env: { CODEX_PATH: 'codex', FLEET_CODEX: 'codex' },
  steer: 'steering',
  modes: {
    readOnly: { agentMode: 'read-only', policy: 'deny' },
    bypassPermissions: { agentMode: 'workspace-write', policy: 'deny' },
    dontAsk: { agentMode: 'workspace-write', policy: 'deny' },
    default: { agentMode: 'workspace-write', policy: 'ask' },
  },
  thinking: 'reasoning_effort',
}

// autoProfile: in auto mode, codex takes approvals, reviewer and sandbox from that profile in the person's
// Codex config; the relay still asks for anything codex hands over.
export function codexMode(choice: Choice, mode: Mode, autoProfile?: string): AcpMode {
  return acpMode(codexSpec(autoProfile), choice.tools === 'read', mode)
}

// default: no mode is sent, and codex-acp starts in the default permission profile of the person's Codex config.
const codexSpec = (autoProfile?: string): AcpSpec =>
  autoProfile
    ? {
        ...CODEX,
        modes: {
          ...CODEX.modes,
          auto: { ...(autoProfile === 'default' ? {} : { agentMode: `permission-profile:${autoProfile}` }), policy: 'ask' },
        },
      }
    : CODEX

// A provider name goes into Codex's config, so it takes only these characters.
const PROVIDER = /^[A-Za-z0-9_.-]+$/

// provider/id runs model id on that model provider of the person's Codex config, as pi reads provider/id;
// a value with no slash is a model id on the default provider.
export function codexModel(model: string | undefined): { provider?: string; id?: string } | { error: string } {
  if (model === undefined) return {}
  const slash = model.indexOf('/')
  if (slash < 0) return { id: model }
  const provider = model.slice(0, slash)
  const id = model.slice(slash + 1)
  if (!PROVIDER.test(provider))
    return {
      error: `codex model provider "${provider}" is not a valid name, so this message did not run: a provider name has only letters, digits, _, - and ., and names a [model_providers] entry of your Codex config.`,
    }
  if (id === '')
    return { error: `codex model "${model}" names no model id after the provider, so this message did not run: write provider/id.` }
  return { provider, id }
}

// One environment: the read-only guard's CODEX_CONFIG switches and CODEX_PATH, and the chosen provider, none dropped.
function sessionConfig(guard: Readonly<Record<string, string>> | undefined, provider?: string, id?: string) {
  const guarded: Record<string, unknown> = guard?.CODEX_CONFIG ? JSON.parse(guard.CODEX_CONFIG) : {}
  if (provider === undefined) return guard
  return { ...guard, CODEX_CONFIG: JSON.stringify({ ...guarded, model_provider: provider, model: id }) }
}

const REPORT_BLOCKS = 'In your final report, list each sandbox block or permission request you met.'
export const CODEX_WORKER_NOTE = [
  'When the sandbox blocks a command you need, such as a git write, a package cache or a network call, request approval and retry.',
  'Do not stop, and do not work around it by writing elsewhere.',
  'When the task asks for commits, commit your own work in the folder you were given, and stay inside it.',
  REPORT_BLOCKS,
].join(' ')
// Keep the task aligned with this turn's sandbox. The relay enforces the denial independently.
export const CODEX_SCOPED_NOTE = [
  'For this message write only in the working folder and any extra folders declared for this message.',
  'Sandbox escalation requests are denied. Report blocked commands without retrying outside the sandbox.',
  'Do not run git add, git commit or any other git write. Leave .git alone. Claude will read the diff and commit.',
  REPORT_BLOCKS,
].join(' ')
// Read-only runs report blocked commands instead of asking to leave the sandbox.
export const CODEX_READ_ONLY_NOTE = [
  'This run is read-only: do not edit files.',
  'When the sandbox blocks a command, do not work around it by writing somewhere else; say what you could not do.',
  'Stay inside the folder you were given.',
  REPORT_BLOCKS,
].join(' ')
// Codex skips AGENTS.md in a folder it does not trust.
export const CODEX_PROJECT_CONFIG_OFF_NOTE = [
  "Codex did not load this project's .codex config or its AGENTS.md files for this run.",
  'Before you start, read AGENTS.md in the working folder and in each folder above it, up to the root of the repository.',
].join(' ')

const untrusted = (root: string) => ({ CODEX_PATH: `${root}/relay/codex-untrusted.mjs` })

export const codex = {
  name: 'codex',
  bin: 'codex',
  usageReports: 'context-size',
  about: "Codex CLI agent: OpenAI's models, own tools in Codex's sandbox; asks you before going past it.",
  // The models Codex's own picker lists, best first; hidden ones are internal.
  catalogue: {
    argv: ['codex', 'debug', 'models'],
    ids: (stdout: string) => {
      try {
        const { models } = JSON.parse(stdout) as { models?: { slug?: unknown; visibility?: unknown; priority?: unknown }[] }
        return (models ?? [])
          .filter((m) => m.visibility === 'list' && typeof m.slug === 'string')
          .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
          .map((m) => m.slug as string)
      } catch {
        return []
      }
    },
  },
  tiers: {
    about: {
      luna: 'fast, only for small, fully specified mechanical edits',
      terra: 'balanced, only for fully specified mechanical coding',
      sol: 'workhorse, only for larger fully specified mechanical coding',
      astra: 'frontier, for any work that needs judgement, reasoning, design or review',
    },
    default: 'sol',
    belongs: (id: string, tier: string) => id.endsWith(`-${tier}`),
  },
  tools: {
    read: 'Codex runs commands in its read-only sandbox and cannot edit files.',
    write: 'Codex edits files and runs commands in its workspace sandbox, and asks you before going past it.',
  },
  thinking: THINKING,
  modelRefused: (model) => {
    const chosen = codexModel(model)
    return 'error' in chosen ? chosen.error : undefined
  },
  // codex-acp and its whole dependency tree, locked with integrity hashes in relay/codex-acp.
  relay: {
    install: {
      folderPrefix: 'codex-acp',
      package: '@agentclientprotocol/codex-acp',
      files: ['relay/codex-acp/package.json', 'relay/codex-acp/package-lock.json'],
      entry: 'node_modules/@agentclientprotocol/codex-acp/dist/index.js',
    },
  },
  // codex-acp trusts the working folder, overriding any config (hard-coded in its createSessionConfig),
  // so codex would load a project's .codex/config.toml, whose MCP servers, hooks and exec policies run
  // outside the sandbox. Read-only runs under one, scoped runs and MCP grants use the trust filter.
  projectConfig: {
    folder: '.codex',
    harmless: [],
    own: true,
    env: untrusted,
  },
  // MCP servers run outside Codex's sandbox (openai/codex#7635), so a read-only run lists them and
  // switches off unlisted servers and plugins, in the session config codex-acp merges (CODEX_CONFIG).
  readOnlyGuard: {
    argv: ['codex', 'mcp', 'list', '--json', '--disable', 'plugins'],
    why: 'the MCP servers it would run outside its sandbox could not all be listed and switched off',
    env: (stdout, allowMcp: readonly string[] = []) => {
      try {
        const parsed: unknown = JSON.parse(stdout)
        if (!Array.isArray(parsed)) return undefined
        // Leave matching entries alone, including any disabled by the owner.
        const disabled: string[] = []
        for (const server of parsed) {
          if (!isRecord(server) || typeof server.name !== 'string' || !server.name) return undefined
          if (!matchesMcp(allowMcp, server.name)) disabled.push(server.name)
        }
        const servers = Object.fromEntries(disabled.map((name) => [name, { enabled: false }]))
        return { CODEX_CONFIG: JSON.stringify({ mcp_servers: servers, features: { plugins: false } }) }
      } catch {
        return undefined
      }
    },
  },
  writableFolders: true,
  mcpApprovals: true,
  start: ({ choice, prompt, session, root, inbox, guard, mode, installed, autoProfile, writable, allowMcp, resetWorkspace }) => {
    // A profile can approve before the relay sees a request. Use workspace-write and deny at the
    // relay in every mode, keeping the stricter read-only mode when it applies.
    const scoped = choice.folder !== undefined || !!writable?.length
    const spec = scoped ? { ...CODEX, modes: { ...CODEX.modes, default: CODEX.modes.bypassPermissions } } : codexSpec(autoProfile)
    const readOnly = acpMode(spec, choice.tools === 'read', mode).agentMode === 'read-only'
    // Fail closed: without the guard, MCP servers would run outside the read-only sandbox.
    if (readOnly && guard === undefined) throw new Error('codex cannot prove read-only without its MCP guard')
    if (installed === undefined) throw new Error('codex-acp is not installed')
    const chosen = codexModel(choice.model)
    if ('error' in chosen) throw new Error(chosen.error)
    const { provider, id } = chosen
    const env = sessionConfig(readOnly ? guard : undefined, provider, id)
    const workspace = scoped || resetWorkspace
    // A project can supply a matching server or override the user's, even for an exact grant.
    // Suppress project trust independently of the workspace roots and the ask/deny policy.
    const trustOff = scoped || !!allowMcp?.length || !!guard?.CODEX_PATH
    return acpStart(spec, {
      root,
      prompt,
      readOnly: choice.tools === 'read',
      mode,
      inbox,
      session,
      // A provider's model goes in the session config: codex-acp refuses a model option its list lacks.
      ...(provider ? {} : { model: id }),
      thinking: choice.thinking,
      command: ['node', installed],
      allowMcp,
      // codex-acp trusts cwd and every additional directory, even on resume. Override the whole table.
      env: {
        ...env,
        ...(workspace || trustOff ? untrusted(root) : {}),
        FLEET_WORKSPACE: workspace ? (trustOff ? 'untrusted' : 'reset') : '',
      },
      // A read-only run writes nowhere: begin drops the lines, and this keeps it so.
      ...(readOnly || !writable?.length ? {} : { writable }),
    })
  },
  workerNote: (readOnly, projectConfigOff, scoped) =>
    [
      readOnly ? CODEX_READ_ONLY_NOTE : scoped ? CODEX_SCOPED_NOTE : CODEX_WORKER_NOTE,
      ...(projectConfigOff ? [CODEX_PROJECT_CONFIG_OFF_NOTE] : []),
    ].join(' '),
  // Its sandbox keeps .git read-only, so a worker committing its own work would ask twice per commit.
  allowsUnasked: (ask) => ask.command !== undefined && plainGitWrite(ask.command),
  events: () => relayEvents(),
  failure: (_exit, stderr) =>
    sessionLost(stderr)
      ? {
          message:
            "codex could not find this agent's earlier session, so this message did not run. Send it again to start a new codex session.",
          sessionLost: true,
        }
      : undefined,
} as const satisfies Adapter
