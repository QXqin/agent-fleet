---
name: guide
description: "Use only when the person has asked for fleet, fleet:codex or fleet:pi by name, before starting the agent they asked for: how to brief a fleet worker, set its option lines, pick its model, steer it and check what it hands back. Not for other delegation, parallel work or second opinions the person did not ask fleet for."
---

# Running a fleet agent

A fleet agent runs another coding harness, such as the Codex CLI or pi, as a Claude Code subagent.

## Pick the harness

| | `fleet:codex` | `fleet:pi` |
| --- | --- | --- |
| Models | By a name from the person's model file, tier word or id on their default Codex provider; `provider/id` runs another provider from their Codex config | Any provider pi has a credential for, by a name from the person's model file or by id |
| No tools line | Writable: edits inside Codex's sandbox | Read-only: only read, grep, find and ls |
| Writable run | Edits inside Codex's sandbox and asks before going past it; in bypass mode, anything past it is denied. A tools line carries over to the agent's later messages | Only for a message that says `tools: write`: edits and runs commands as the person, with no sandbox and no questions. The next message without the line is read-only again |
| Read-only run | Runs commands in a read-only sandbox | Has only read, grep, find and ls: no shell, so it cannot run a test or a script |
| Commits | Commits its own work, except in bypass mode, where the commit is denied | Commits only with `tools: write` and when the brief tells it to |

- A task that must run commands and change nothing goes to `fleet:codex` with `tools: read`.
- Each `fleet:pi` message is read-only unless that message says `tools: write`; the line never carries over to a follow-up, and plan mode ignores it. Give the line only when the person asked for pi to edit files or run commands, and give it again on each follow-up that must write.
- A `fleet:pi` worker has only pi's built-in read, bash, edit, write, grep, find and ls: no extension tools, MCP servers or codemode, so that each write can be checked as it starts. A brief for pi asks for work those tools can do.
- A message to a running pi worker, a steer or an `interrupt:`, follows the same rule, from the moment it reaches pi's process, before the model reads it: a message without `tools: write` takes write access back at once, so every tool call that has not started yet is refused, even one the model planned before it saw the message or one waiting to start beside its siblings. A tool already running finishes; a file can be left half changed. Several messages that arrive between two model requests may write only if every one says so.
- The write access of a `tools: write` message lasts until the next message reaches the worker; in that time it may also redo a write an earlier message was refused.
- A task that must run commands on one of pi's models needs `tools: write`, even when it changes nothing, such as a `gh` query. The brief says to change nothing, and to say in one line and stop if the worker has no shell.
- A `fleet:pi` worker with `tools: write` gets a brief that names every folder it may change, because nothing else limits it.

## Brief it fully

The worker starts with no context. Every brief names:

- The goal.
- The exact folder: a git worktree for code changes.
- The files or area to touch.
- The constraints.
- The commands that prove the work.
- The commit rule: the worker commits its own work, one conventional commit per change, and does not push or merge.
- The report wanted: commits, test counts, judgement calls, and for Codex every sandbox block it met.

## Put option lines first

Option lines go at the very top of the prompt, one per line, before the task:

```
model: <name, tier or model id>
tools: read
thinking: <level>
brief: <absolute path>
folder: <absolute path>
writable: <absolute path>
allow-mcp: <server>/<tool>
```

- `model:` with a tier picks the newest listed model of that tier. With no model line, the agent runs the default tier. The agent type's description lists the tiers. Which model to pick is under "Choose the model".
- `model:` with a name from the person's model file picks that model and thinking level; the description lists the names, and a file default replaces the default tier.
- For a pi name whose model pi lists, the description gives the model's context window and maximum output, such as `(164K context, 8K output; ...)`. Keep the brief and the files it names inside the context window, and ask for a report shorter than the maximum output. A Codex name, a tier word and a pi name on a provider pi does not list show no size.
- `tools:` decides what the worker may change. With no tools line a `fleet:codex` worker is writable inside its sandbox and a `fleet:pi` worker is read-only. `tools: read` makes any run read-only, for review or investigation; `tools: write` makes that one pi message writable, and is needed on every pi message that edits files or runs commands. A Codex tools line carries over to its follow-ups; a pi one does not.
- `thinking:` sets the reasoning effort.
- `folder:` sets the working directory for Codex and pi. The first message fixes it even if omitted. Start a new agent to change it. Use an existing absolute path without spaces. Name it in the brief too. Choose a location outside system temporary directories for both folder options. fleet refuses short-name patterns like `GIT~1`, paths in Git metadata, nested repositories and incomplete scans. Use smaller trees if a check exceeds 32 levels, 2,000 subfolders per root or 15 seconds overall.
- `writable:` grants Codex an extra writable folder for one message. Repeat each path on its own line on every follow-up or interrupt that needs it. Read-only runs and pi ignore `writable:` but still honor `folder:`. pi has no sandbox.
- Use `allow-mcp:` only for a trusted read-only tool the task needs. Write one line per tool. A trailing `*` on a nonempty server prefix covers names such as `tavily` and `tavily-2` in `allow-mcp: tavily*/tavily_search`. Spell the tool exactly. fleet automatically approves each matching call for this message without checking arguments. pi ignores this option and says so.

- `brief:` names an absolute path, with no spaces, to a text file of at most 65,536 bytes. Its text goes before that message's task, for that message only. Use it to fan one shared brief out to several workers: write the brief once, then send each worker only its own part:

```
brief: /path/to/repo/.agent-history/fanout/brief.md
Your slice: the parser in src/parse.ts.
```

A prompt of only `fleet-help` lists the options without running a worker.

## Choose the model

Choose the model by the work, for every harness:

- Work that needs judgement, reasoning, design or review runs on the most capable model offered. For Codex that is the frontier tier. For pi it is the most capable model of the family wanted, as the description's text for each name says.
- A lesser model runs only clear, fully specified mechanical work: the brief gives explicit steps and leaves no decision to the worker.
- A specialised model runs the task it is for, such as image generation or security review, when the description names one.
- When unsure whether work is mechanical, it is not: use the most capable model.

With no model line, a worker runs the model file's default, else the default tier, which can be a lesser model. Check the description's `No model line:` text, and add a model line when the work needs more.

## Choose a Codex tier

- Frontier tier: any work that needs judgement, reasoning, design or review.
- Workhorse and balanced tiers: fully specified mechanical coding only.
- Fast tier: small, fully specified mechanical edits only. Give it explicit steps, including the commit. It can stop at a sandbox error instead of requesting approval, or leave a commit undone.

## Steer a running worker

- `SendMessage` to the agent reaches the worker at its next step.
- A message starting `interrupt:` stops the current step. Repeat the `writable:` and `allow-mcp:` grants the replacement task needs. Omitting a grant revokes it. Without folder or MCP options in effect or requested, an ordinary interrupt passes through unchanged, with pi still checking its tools line. Steers cannot carry folder or MCP options and are refused while extra writable folders or MCP grants are active.
- After the worker finishes, a follow-up `SendMessage` continues the same worker with its context.
- Text typed into the agent's own view reaches the worker at its next step, which can be over a minute away, and cannot interrupt a step; use `SendMessage` to steer.
- An agent does not finish while its own view is open. After typing into an agent's view, switch back to the main view. When driving another session through tmux, the view opens from the main prompt with Down, Down, Enter.

## Check the hand-back

- Treat the report as a claim: read the diff and run the tests yourself.
- Above the model line, `Worker activity:` lists the files the worker changed, the commands it ran and how many URLs it fetched, taken from its tool calls; check it against the report and the diff.
- A pi answer also carries a `Worker tokens:` line with the run's summed tokens and its model-call count; a Codex answer has none.
- The answer ends with the model that ran.
- A refusal or a denied permission is stated in the hand-back.
- A hand-back with no model at its end means no model ran.
- A pi worker that reports only read, grep, find and ls ran read-only. When fleet chose that because it had no record of the mode the agent was spawned with, the answer ends with a sentence that says so; start a new agent for the task.

## When a worker does not start

- **No credential for the provider.** A worker's harness reads its keys from two places: the harness's own stored sign-in (`/login` inside pi, `codex login`), which works in every folder, and the environment of the Claude Code session, which holds only what the folder Claude Code started in loads. A key that exists only in one project's environment is missing in a session started in another folder, so the same agent works in one session and fails in the next. Check whether the variable is set by name, never print its value, and tell the person; do not retry on the same provider.
- **A key command fails.** A pi provider can take its key from a shell command in pi's `models.json`. When that command fails, the hand-back names the command and leaves out the command's own message, so run the command by hand to read the reason, such as an expired cloud sign-in.
- **The agent type is not offered.** fleet registers an agent type only when its CLI is on PATH at session start.
- **A named model is refused.** fleet reads the model file at each agent start, so a name added after session start works even though the agent type's description does not list it; a refused name is missing from the file under that harness, or that part of the file was skipped; fleet logs one line per skipped part.
- **A named model's id is not offered by the harness.** The model file holds literal ids, and a provider can retire one. fleet logs such a name at session start, at most once a day, and leaves it out of the agent type's description; a run that names it still goes to the harness. The person runs `/fleet:models` to compare the file with each harness's live list.

## Permissions

- With an explicit working folder or extra writable folders, fleet denies sandbox escalations without a dialog, including in auto mode. Codex enforces the sandbox. Read the diff and commit yourself. For command-line network access, dispatch a separate worker without these options.
- `allow-mcp:` works in all modes. Read-only Codex runs keep only matching servers, with plugins off. MCP servers operate outside the sandbox. Other tools on those servers can still run if Codex permits them without asking. Check automatic approvals and denials in the worker's answer.
- In ordinary auto mode the worker runs with the person's Codex permission profile, and Codex's own reviewer decides what leaves the sandbox.
- Codex in bypass mode: the worker keeps to its sandbox, and every request past it, a commit included, is denied without a dialog. Commit its work yourself after reading the diff.
- In ordinary default and accept-edits runs Codex permission requests open a dialog except for matching `allow-mcp:` calls and a plain `git add` or `git commit`.
- Plan mode and `tools: read` are read-only.
- A read-only Codex run in a folder with a project `.codex` folder starts. Codex loads none of that project's config, MCP servers or hooks, and does not load `AGENTS.md` itself: the worker's first prompt tells it to read `AGENTS.md`.
- pi never asks for permission. Each message is read-only unless it says `tools: write`; for that message it has no dialogs and runs its tools as the person, with no sandbox.
