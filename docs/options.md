# Options and settings

## Option lines

Ask in plain language, naming fleet: "Have fleet:codex review src/api". With no option lines a Codex worker can do everything its harness allows: read and edit files and run commands in its sandbox. A pi message with no tools line is read-only. Optional lines at the top of the prompt set options. `model:` and `thinking:` carry over to that agent's follow-ups, and so does a Codex `tools:` line; `folder:` is set by the agent's first message and holds for all of them; `brief:`, `writable:`, `allow-mcp:` and a pi `tools:` line hold for their own message only; `tools: read` makes a run read-only and `tools: write` makes one pi message writable.

| Line | Effect |
| --- | --- |
| `model: <name>` | A model and thinking level named in the model file (see [Model file](model-file.md)) |
| `model: <model>` | The Codex model, on the default model provider of your Codex config |
| `model: <provider>/<id>` | Model `id` on the model provider `provider`, which must be a `[model_providers]` entry in your Codex config (`~/.codex/config.toml`), for example `myprovider/gpt-6-sol`. A provider name has only letters, digits, `_`, `-` and `.`; any other is refused. Tier words do not apply after the slash |
| `model: <tier>` | The newest model of that tier that Codex lists: `luna` (fast), `terra` (balanced), `sol` (workhorse) or `astra` (frontier); a tier with no listed model is refused. `astra` is for any work that needs judgement, reasoning, design or review; the other tiers are for clear, fully specified mechanical work only. With no model line, the first message runs the model file's default, else the newest listed `sol` model, then Codex's own default when none is listed; follow-ups keep the agent's model |
| `tools: read` | Read-only, whatever the permission mode |
| `tools: write` | Writable. For Codex the same as no tools line, and it carries over. For pi, the only way to give it bash, edit and write, for this message only: the next message without it is read-only. In plan mode the run stays read-only, and nothing is kept |
| `thinking: <level>` | Reasoning effort, `minimal` to `persistent`; an unknown level is refused |
| `brief: <path>` | Puts the text of that file before this message's task, for this message only; not kept for follow-ups. The path is absolute with no spaces (it cannot be quoted): from `/`, or on Windows from a drive, as `C:/briefs/a.md`, and the file is at most 65,536 bytes; a relative, missing, unreadable or larger file is refused |
| `folder: <path>` | Start Codex or pi in an existing folder such as a git worktree. Use an absolute path without spaces (drive paths only on Windows). The first message fixes the agent's folder even if it omits this line. Start another agent to change folders. For pi this sets the working directory only. |
| `writable: <path>` | Give a Codex worker one extra writable folder per line, using the same path rules as `folder:`. Repeat each grant on every follow-up or `interrupt:` that needs it. Omission removes the grant when the new run starts. pi and read-only runs ignore `writable:` and say so in the answer. They still honor `folder:`. |
| `allow-mcp: <server>/<tool>` | For Codex, approve each matching MCP call once without a dialog for this message. Use **only trusted read-only tools**. fleet does not inspect arguments. Repeat the line for each tool. `tavily*/tavily_search` matches `tavily` and `tavily-2`. pi ignores the line and says so in its answer. |
| `fleet-help` | Lists the options instead of running the worker |

Choose a directory outside system temporary folders such as `/tmp`, `$TMPDIR` and `%TEMP%`. Codex may already allow writes there, including to nested Git metadata. Use the full path without `~` followed by a digit or a colon outside a drive prefix. fleet resolves each explicit working folder and active writable folder and checks the whole tree outside its top-level `.git`. It refuses paths in Git metadata, nested repositories (including bare or separate Git directories), links or special entries in the tree and incomplete checks. Choose a smaller folder if the scan exceeds 32 levels, 2,000 subfolders per root or 15 seconds overall.

For `allow-mcp:`, names are case-sensitive and use letters A–Z or a–z, digits, `_`, `.` or `-`. Only a nonempty server prefix can end in `*`. Spell the entire tool name. A malformed line stops the task.

Send `folder:`, `writable:` and `allow-mcp:` with the task in a single message. A steer cannot carry these options. While a Codex writable or MCP grant is active, fleet refuses ordinary steers. Send `interrupt:` with the new options and task or wait for a follow-up. Repeat each grant that still applies. Omitted grants expire. fleet checks incoming options before cancelling the current step. Without these options in effect or requested, ordinary interrupts pass through unchanged. The pi gate still checks that message's tools line.

With a fixed `folder:` or an active `writable:`, fleet denies sandbox escalations without a dialog. Read the diff and commit yourself. In read-only runs, only servers matching `allow-mcp:` can remain enabled. The answer lists automatic MCP approvals alongside denied requests. See [Permissions](permissions.md#mcp-approvals) for the limits.

For pi, a model line takes a pi `--model` pattern, best as `provider/id` from `pi --list-models`, the same form a Codex model line takes for a provider of the Codex config; pi has no tiers, and with no model line pi runs the model file's default, else its own default. `thinking:` takes `off` to `max`.

A message to a running agent reaches Codex or pi at its next step; a message starting `interrupt:` stops the current step first. Before that, a `Worker activity:` line records what the run did, from its tool calls: the files it changed, the commands it ran (as the harness titles them) and how many URLs it fetched, each list capped. A run that did none of these has no such line. A pi answer adds a `Worker tokens:` line after it, with the tokens the run's model calls sent and received, summed across the turn, and how many calls there were; a Codex answer has none, since Codex reports only its context size. An answer ends with the model the harness reports, or `model not reported`.

The worker process of an agent started with a name (`Agent({ name: 'worker-a' })`) gets that name in `FLEET_AGENT_NAME`, on every turn and when the agent is continued, so a tool server its harness starts can tell which worker it serves; an unnamed agent's process has no such variable. It also gets the model the run passes to the harness in `FLEET_AGENT_MODEL`, a model-file name resolved to its full id (`model: deep` gives `google/gemini-2.5-pro`); a run on the harness's own default model has no such variable.

The plugin's `fleet:guide` skill tells Claude how to brief, run, steer and check a fleet agent. Claude starts a fleet agent only when you ask for fleet, `fleet:codex` or `fleet:pi` by name, and loads the skill before the first one; neither the agent descriptions nor the skill suggest fleet for other work. It is not named `delegate`, so a skill of your own by that name keeps it.

## Plugin settings

In `/config`, or `pluginConfigs` in `settings.json`:

- `timeoutMinutes` (default 30): a longer run is stopped; its partial output is kept.
- `codexAutoProfile` (default `default`): the permission profile a Codex agent runs with when it starts while Claude Code is in auto mode. `default` is the default profile of your Codex config; a name picks another profile from that config; `off` keeps the dialog. A name with characters other than letters, digits, `_`, `-`, `.` and `:` is ignored, and fleet says so in its log at session start.
- `codexAcp` (default `pinned`): `pinned` installs the locked codex-acp, hash-checked, with no install scripts. `latest` installs the newest codex-acp from npm once per Claude Code session.

## Context size

Claude Code does not know a Codex model's context size and would stop the agent at 200k tokens. While a Claude model is the main one, fleet sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to 1000000000, unless you set it yourself, and removes its own value when `/model` switches to a non-Claude model.
