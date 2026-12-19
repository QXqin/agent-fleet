# Changelog

Each release is a `chore: release <version>` commit; from 0.13.1 each also has a Git tag and a GitHub release.

## Unreleased

- `allow-mcp: server/tool` approves a trusted read-only MCP tool for one Codex message in any permission mode. A trailing `*` matches a server prefix. Read-only runs keep only matching servers. The answer lists automatic approvals. pi ignores the option and reports it.

- Ordinary Codex interrupts keep the same connection. Ordinary Codex and pi interrupts leave model and brief lines in the message. fleet checks folder changes before interrupting and keeps the original folder for existing pi agents. Ordinary Codex runs inherit `CODEX_CONFIG` as before.
- Folder checks reject system temporary directories, short-name and stream aliases, and Git metadata in bare repositories and separate Git directories. See [Permissions](docs/permissions.md) for the limits of sandbox protection and saved Codex approval rules.

- `folder:` sets a Codex or pi agent's working folder on its first message. `writable:` gives Codex extra writable folders for one message. Follow-ups and interrupts replace those grants, including on resume. Send folder options separately from steers. pi and read-only runs ignore only the extra grants.
- fleet checks each named root for nested repositories and refuses incomplete checks. In Codex runs with an explicit working folder or active extra grants, fleet suppresses project trust and denies sandbox escalations without a dialog, even in auto mode. Read the diff and commit yourself. See [Permissions](docs/permissions.md).
- Under fleet, pi has only its built-in tools: read, bash, edit, write, grep, find and ls (`--tools`, `--no-mcp`). The gate registers its own bash, edit and write, made by pi's own factories with pi's settings, which check the permission again as they start, so a call that passed its check and waits to start beside its siblings is refused once a read-only message has arrived. Extension tools, MCP servers and codemode are not offered in a fleet run, and an extension with its own bash, edit or write keeps the gate, and so the run, from loading. pi used outside fleet is unchanged.
- fleet's write marker no longer reaches pi's model: the gate checks it and takes it off the prompt and each steer before pi stores or sends them, and off any older message in a model request. A gate that fails while it waits for fleet's go, for example on a key file it cannot read, drops the prompt as it does when the go never comes; before, pi went on with the task.
- A message to a running pi worker takes effect when it reaches pi's process, not when the model reads it: fleet's gate now reads the inbox itself and judges each message as it reads it, so a message without `tools: write` stops every tool call that has not started, including ones the model planned before it saw the message. A call already running is not stopped. The separate inbox extension is gone.
- A pi run starts through a handshake: the gate proves itself once every handler is in place, fleet checks the proof at pi's first line and writes its go, and only then does the prompt reach the model; until then every tool call is refused. A run whose proof is missing, that prints nothing for two minutes, or that exits first, is stopped with its task never started.
- The gate key and inbox folders are made the user's alone (0700, or an ACL on Windows); each run has its own inbox file, removed at its end once its writes are done; key files a crash left are swept after an hour, inbox files after a day. A run that cannot have its gate leaves no inbox behind for a message to be reported delivered to.
- Overlapping resumes of one agent: each turn's steps take the terms of the resume that started that turn.
- A notice from a run an interrupt replaced stays in the turn's answer.
- In Claude Code's bypass mode a Codex worker keeps to its sandbox: the relay denies every request past it, a commit included, where it approved them before. Bypass mode lets Claude's own tools run unasked; it no longer lets another model's harness out of its sandbox.
- Each pi message is read-only unless it says `tools: write` itself. pi now starts with all its tools under fleet's gate, a pi extension that lets a tool other than read, grep, find and ls run only while the newest message opened with a write marker fleet made under a key for that run. The first prompt, a steer, an interrupt and each of several messages delivered together are judged by their own tools line; a batch by the strictest. A run whose gate does not load does not run. The line is never stored and is ignored in plan mode. A Codex tools line still carries over.
- A resume's permission mode applies to its steps at once and reaches the agent's record only once the spawn is accepted: a denied or failed resume leaves the agent as it was. A turn that starts before its spawn returns leaves no seed for a later empty turn.
- The relay's notices, such as a Windows job it could not make or processes it could not end, close the answer of a failed run too.
- The Windows job helper checks that its parent is the relay before it opens it, and joins it to the job only when the relay asks; the relay no longer takes RELAY_POWERSHELL, and the helper runs without -ExecutionPolicy Bypass.
- The agent types are registered by the same PATH rules as `/fleet:models` uses: on Windows by PATHEXT, quoted entries too.
- The plugin's skill is `fleet:guide`, not `fleet:delegate`, so a skill of the person's own named `delegate` keeps that name. The skill and the agent descriptions ask for a fleet agent only when the person names fleet, and no longer suggest one for a second opinion or parallel work.
- A resumed agent's first step takes the resume's permission mode, even when it starts before the spawn hook returns.
- Option lines are read when the prompt ends its lines with CRLF.
- A `brief:` drive path, such as `C:/briefs/a.md`, is taken on Windows only.
- `/fleet:models` takes a quoted PATH entry on Windows, and checks that a CLI is executable by this user elsewhere.
- A Windows CI job runs the relay, step server and script tests, the Windows process tests among them.
- On Windows each Codex run is held in a job object: codex-acp and every process under it, a detached one included, end when the relay does, however it ends. A Windows PowerShell helper makes the job; when it cannot, the answer says so and the relay falls back to `taskkill /T`.
- `/fleet:models` finds each CLI on PATH without `/bin/sh`, and runs a Windows `.cmd` such as `pi.cmd`.
- The model file page shows how to make a literal model id, such as `gpt-6.3-astra`, the Codex default.

## 0.16.0 - 2026-12-12

- A read-only Codex run (`tools: read`, or plan mode) starts in a folder that holds a project `.codex` folder, where it was refused before. fleet marks the working folder and each folder above it untrusted for that run, so Codex leaves the project's config, MCP servers, hooks and exec policies switched off.
- In such a run Codex also skips the project's `AGENTS.md` files, so the worker's first prompt tells it to read them.
- The contact check proves on the installed Codex that a project MCP server stays off in an untrusted folder.

## 0.15.0 - 2026-12-11

- Each agent type's description states how to pick a model: the most capable model for work that needs judgement, reasoning, design or review, a lesser model only for clear, fully specified mechanical work, and a specialised model when the task needs one.
- The Codex tier texts name `astra` for work that needs judgement, and `luna`, `terra` and `sol` for fully specified mechanical work only. The default tier is unchanged.
- The `fleet:delegate` skill has a "Choose the model" section for every harness.

## 0.14.0 - 2026-12-10

- The pi agent type's description shows the context window and maximum output of each model file name whose model `pi --list-models` lists, such as `kimi (1M context, 16K output; ...)`. Codex names and tier words show none.

## 0.13.3 - 2026-12-05

- On a machine where an organization's security mod runs first, a message typed to a running fleet agent no longer raises a "hook was skipped" notice: the hook listens only for delivery rows.

## 0.13.2 - 2026-12-04

- A fleet agent's row shows the agent type once.

## 0.13.1 - 2026-12-04

- A fleet agent's row in Claude Code's agent list gets its text from a render hook; the deprecated `subagentStatusLine` setting is removed.
- The README covers install from GitHub, a first run and permissions; the reference pages are under `docs/`.
- The plugin and marketplace descriptions name both Codex and pi.
- The checks run on each push to `main` and each pull request, as well as daily.

## 0.13.0 - 2026-12-04

- The worker process gets the run's model in `FLEET_AGENT_MODEL`.

## 0.12.0 - 2026-12-04

- The worker process of a named agent gets that name in `FLEET_AGENT_NAME`.

## 0.11.0 - 2026-11-30

- A pi answer reports the run's summed token use.
- A new worker is told to read `CLAUDE.md` when the project has no `AGENTS.md`.

## 0.10.0 - 2026-11-30

- A Codex model line of the form `provider/id` runs on that provider of the Codex config.

## 0.9.0 and 0.9.1 - 2026-11-26

- The hand-back records what the worker did: files changed, commands run, URLs fetched.
- A `brief:` line puts a shared brief file before the prompt.
- A message with no tools line runs writable.
- Names whose model the harness no longer lists are left out of the agent description.
- Read-only pi runs load no project `.pi` resources.

## 0.8.0 and 0.8.1 - 2026-11-15

- The model file is read at each agent start, so an edit needs no restart.
- At session start fleet logs model file names whose id the harness no longer lists, and says when Codex is not signed in or pi is another major version.
- `pnpm bump-version` sets every version field, and `pnpm check-version` checks they match.

## 0.7.0 to 0.7.7 - 2026-11-13 to 2026-11-14

- A model file names model and thinking-level combinations for each harness.
- `/fleet:models` and `scripts/models-check.mjs` compare the model file with each harness's live model list.
- The agent's row shows the model and each tool call.
- A pi run with no credential for its provider says what to do.

## 0.6.0 to 0.6.2 - 2026-11-13

- The pi harness: `fleet:pi`.

## 0.5.0 to 0.5.2 - 2026-11-13

- The `fleet:delegate` skill tells Claude how to brief, steer and check a worker.
- A new Codex session's first prompt opens with a short note from fleet.
- Auto mode uses the default permission profile of the person's Codex config.

## 0.1.1 to 0.4.0 - 2026-11-13

- `fleet:codex`: the Codex CLI as a Claude Code subagent type, with tier words for models, a permission profile in auto mode, and a plain `git add` or `git commit` allowed without a dialog.
