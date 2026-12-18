import type { Steps } from './acp/steps'
import type { Adapter } from './adapter'
import type { Children } from './children'
import type { Installs } from './install'
import type { NamedModels } from './model-file'
import type { Activity } from './progress'
import type { Records } from './record'
import type { Inbox } from './steer'

// One turn of a fleet agent. done: its run has answered, so a later step of the turn replays the answer.
// wake: a nested agent's end that reached a fleet agent as a new turn, which runs nothing.
// parts: the messages the prompt was made of, each as sent, when it was more than one.
export type Turn = { prompt: string; parts?: readonly string[]; done?: true; wake?: true }

// A resume's terms until its spawn is accepted: the steps of the turn it started read them, and the
// record keeps the old ones. turnId: that turn, the first of the agent's to start once the resume was asked.
export type Terms = { harness: string; handback: boolean; mode: string }
export type Resuming = { readonly gen: number; readonly terms: Terms; turnId?: string }

// Facts about an agent are in its record (record.ts); the rest is what runs now, in this process.
export type World = Steps &
  Children &
  Records &
  Installs & {
    adapters: ReadonlyMap<string, Adapter>
    latest: ReadonlySet<string> // harnesses whose ACP adapter installs the newest, not the pinned one
    autoProfile?: string // the Codex permission profile an auto-mode run uses
    timeoutMinutes: number
    named: Map<string, NamedModels> // each harness's part of the model file, read at session start and each agent start
    registered: Set<string> // harnesses given an agent type this session
    modelText: string // the model file as last read, empty when missing
    turns: Map<string, Turn>
    seeds: Map<string, string> // a spawn's prompt, until its first turn starts
    others: Set<string> // agents that are not fleet's
    starting: Set<Promise<void>> // fleet spawns whose record is not written yet
    inboxes: Map<string, Inbox>
    activity: Map<string, Activity>
    rows: Map<string, string> // a running fleet agent's words for its row in the agent list, drawn by the AgentRow hook
    resuming: Map<string, Resuming[]> // by agent id: resumes under way, oldest first
    resumes: number // the last resume's generation
    turnTerms: Map<string, Terms> // by turn id: an accepted resume's terms, for its turn's steps until it completes
    spawnWatch: Set<Set<string>> // per spawn under way: the agents a turn started for meanwhile
  }
