import type { ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'
import type { Choice } from '../types'

export type { Ask, Mode, Norm, Usage } from './acp/norm'

import type { Ask, Mode, Norm } from './acp/norm'

// A model's context window and its longest answer, in tokens, as the harness prints them: 1.0M, 65.5K.
export type ModelSize = { readonly context: string; readonly output: string }
export type ModelSizes = Readonly<Record<string, ModelSize>>
export const isSize = (value: unknown): value is string => typeof value === 'string' && /^\d+(\.\d+)?[KM]?$/.test(value)

export type Adapter = {
  readonly name: string
  readonly bin: string
  readonly about: string // the agent type's one-line description starts with it
  // How the harness lists the models this person can use, in its own order.
  readonly catalogue: {
    readonly argv: readonly string[]
    ids(stdout: string): string[]
    // Optional: each listed id's limits, for a harness whose list gives them.
    sizes?(stdout: string): Record<string, ModelSize>
  }
  // Words a model line may give instead of an id, each with what it is for. A tier names the first
  // listed model that belongs to it: the catalogue lists the newest first.
  readonly tiers?: {
    readonly about: Readonly<Record<string, string>>
    readonly default?: string // the tier a first message with no model line runs
    belongs(id: string, tier: string): boolean
  }
  // The only values a tools line may take, each with what the worker can do under it; the first is read-only.
  readonly tools: Readonly<Record<string, string>>
  // Optional: the tools value of a message with no tools line, one of `tools`. With it, a tools line holds
  // for its own message alone and is never kept, so each message that needs more says so; without it, a
  // tools line carries over to the agent's later messages and none gets everything the harness allows.
  // A harness that nothing but its tool list keeps to the project names its read-only value here.
  readonly toolsPerMessage?: string
  readonly thinking: readonly string[]
  // What a usage event counts: each-call, the tokens of one model call, which add up to the run's use;
  // context-size, the session's context so far, which a sum would count again at each call.
  readonly usageReports: 'each-call' | 'context-size'
  // Optional: why a resolved model value cannot run, in plain words; turn.ts refuses the message with it.
  modelRefused?(model: string): string | undefined
  // A folder of project config the harness loads code from before any permission applies. A read-only
  // run that finds one in the working folder or any folder above it, holding more than the `harmless`
  // entries, or that cannot check them all, runs with `env`, which keeps that config from loading;
  // root is the plugin's folder. workerNote is told.
  // own: the person's own ~/<folder> is their config, not a project's, and does not count.
  readonly projectConfig?: {
    readonly folder: string
    readonly harmless: readonly string[]
    readonly own?: boolean
    env(root: string): Record<string, string>
  }
  // What a read-only run runs first, and the environment its output requires: when the harness cannot
  // prove it, turn.ts refuses the run. env returns undefined when the output does not prove it.
  readonly readOnlyGuard?: {
    readonly argv: readonly string[]
    env(stdout: string, allowMcp?: readonly string[]): Record<string, string> | undefined
    readonly why: string
  }
  // Runs behind relay/relay.mjs, which needs Node 22.18 or later. install: an ACP adapter fleet installs
  // once from a lockfile it ships, into ~/.claude/agent-fleet/acp/<folderPrefix>-<pinned version>; start then gets its entry point,
  // from the `latest` folder when the person chose to fetch the newest one instead. Without install, the
  // harness's own command speaks ACP and start gets no entry point.
  readonly relay: {
    readonly install?: {
      readonly folderPrefix: string
      readonly package: string
      readonly files: readonly string[]
      readonly entry: string
    }
  }
  start(c: {
    choice: Choice
    prompt: string
    session?: string
    agentId: string
    root: string
    inbox?: string
    guard?: Readonly<Record<string, string>>
    mode: Mode
    installed?: string
    autoProfile?: string // the codexAutoProfile setting, validated; undefined when empty
    gate?: string // a harness with toolsPerMessage: the file holding this run's gate key (hooks/gate.ts)
    resetWorkspace?: boolean // a previous turn named extra folders that the harness may restore
    allowMcp?: readonly string[]
    writable?: readonly string[] // a harness with writableFolders: more folders this run may write, checked
  }): ProcessSpawnRequest
  // Put before the first prompt and refreshed for scope changes: how to behave in this harness's sandbox.
  // projectConfigOff: the run's project config is kept from loading (projectConfig). scoped: the run has a
  // folder or writable line, so fleet refuses sandbox escalations.
  workerNote?(readOnly: boolean, projectConfigOff: boolean, scoped?: boolean): string
  // Whether its sandbox takes more writable folders (a writable line); a
  // harness without it ignores the line.
  readonly writableFolders?: true
  readonly mcpApprovals?: true
  // A permission question fleet allows once itself, without asking the person; without it every question is asked.
  allowsUnasked?(ask: Ask): boolean
  // A parser per run: message boundaries can depend on earlier lines, and session is what the run asked to resume.
  events(session: string | undefined): (line: string) => Norm[]
  // A known failure in plain words; sessionLost forgets the saved session so the next message starts fresh.
  failure?(exit: ProcessSpawnResult, stderr: string): { message: string; sessionLost?: boolean } | undefined
}

export type PromptAdapter = Pick<Adapter, 'name' | 'thinking' | 'tools' | 'toolsPerMessage' | 'writableFolders' | 'mcpApprovals'>

export const toolModes = (adapter: Pick<Adapter, 'tools'>): string[] => Object.keys(adapter.tools)
// The read-only mode, which plan mode forces.
export const readOnlyTools = (adapter: Pick<Adapter, 'tools'>): string => toolModes(adapter)[0] ?? 'read'
// Whether a run with no tools line is read-only.
export const readOnlyByDefault = (adapter: Pick<Adapter, 'tools' | 'toolsPerMessage'>): boolean =>
  adapter.toolsPerMessage !== undefined && adapter.toolsPerMessage === readOnlyTools(adapter)
export type TierAdapter = Pick<Adapter, 'name' | 'tiers'>
export type HelpAdapter = PromptAdapter & Pick<Adapter, 'bin' | 'about' | 'tiers'>
