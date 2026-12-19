# fleet

A Claude Code plugin that runs the [Codex CLI](https://github.com/openai/codex) and the [pi CLI](https://github.com/earendil-works/pi) as subagents. Claude writes the task, and Codex or pi does the work on its own models. Use it for a second opinion from another model family, or to run coding tasks in parallel. Each worker shows in Claude Code's agent list, streams its steps, and takes follow-up messages.

![Claude Code starts a fleet:codex agent to review a file. The agent list under the prompt shows the Codex worker, its model, the step it is on and its token count.](docs/fleet-codex.png)

Claude spends Claude tokens only to write the task and read the answer. The worker's model calls go to your Codex or pi account.

**Default access:** a Codex worker edits files and runs commands inside the project folder, in Codex's sandbox, and asks you before it does more; in bypass mode anything past the sandbox is denied instead. Each pi message is read-only unless that message says `tools: write`; for that message it has your user account's access to files and commands, with no sandbox and no permission dialogs. Under fleet, pi has only its built-in tools (read, bash, edit, write, grep, find, ls): your pi extensions load, but their tools, MCP servers and codemode are not offered, so that fleet can check each write as it starts. See [Permissions](#permissions).

## Install

| Need | Detail |
| --- | --- |
| Claude Code | 2.1.336 or later |
| Node.js | 22.18 or later, on PATH |
| Codex (or pi) | The Codex CLI, signed in with `codex login`, and `npm` on PATH |
| pi (or Codex) | `npm install -g @earendil-works/pi-coding-agent`, then `/login` inside `pi` |

Install Codex, pi, or both. Then run:

```sh
claude plugin marketplace add kylesnowschwartz/agent-fleet
claude plugin install fleet@agent-fleet
```

Restart Claude Code. fleet adds the agent type `fleet:codex` or `fleet:pi` for each CLI it finds on PATH at session start. The first Codex run uses npm to install [codex-acp](https://github.com/agentclientprotocol/codex-acp), the package that connects fleet to Codex. It installs a fixed version into `~/.claude/agent-fleet/acp/`.

## First run

Ask Claude in plain language:

```text
Use a fleet:codex agent with tools: read to summarize this project's README.md in three bullets.
```

- `tools: read` makes the run read-only. It is an option line: a line at the top of the worker's prompt.
- The worker shows in the agent list while it runs.
- A successful run's answer ends with `— answered by codex, <model>`.
- To continue the same worker, ask Claude to send it a follow-up.
- If the answer says the fleet plugin did not run the task, run `codex --version` in the shell that starts Claude Code. Then restart Claude Code.

## Permissions

| Run | Codex | pi |
| --- | --- | --- |
| No tools line | Writable, as below; a tools line carries over to follow-ups | Read-only, as below; a tools line holds for its own message only |
| Read-only: `tools: read`, or Claude Code's plan mode | Runs commands in a sandbox that blocks file changes | fleet's gate lets it run only read, grep, find and ls |
| Writable: `tools: write` | Edits inside the project folder, in Codex's sandbox. Asks you in a Claude Code dialog before it does more; in bypass or don't-ask mode, denies it without a dialog | Edits files and runs commands as you, and never asks |

- Your prompts and the files a worker reads go to that worker's model provider.
- To authorize a trusted read-only MCP tool for one Codex message, add `allow-mcp: tavily*/tavily_search`. fleet automatically approves matching calls without checking arguments. Read-only runs keep only matching servers. pi ignores this option.
- With `folder:` or an active `writable:`, fleet denies sandbox escalations without a dialog, as it does in bypass mode. Read the diff and commit yourself. In ordinary default-mode runs fleet still allows a plain `git add` or `git commit` without a dialog. See [Permissions](docs/permissions.md) for MCP approvals and sandbox limits.
- Claude Code's bypass mode lets Claude's own tools run unasked; it never lets a Codex worker out of its sandbox.
- With no model line Codex runs the newest `sol` model it lists. To run another model by default, such as `gpt-6.3-astra`, name it as the default in the [model file](docs/model-file.md#a-default-model).
- [docs/permissions.md](docs/permissions.md) covers each permission mode, auto mode, and the limits of a read-only run.

## More

| Topic | Page |
| --- | --- |
| Option lines (`model:`, `tools:`, `thinking:`, `brief:`) and plugin settings | [docs/options.md](docs/options.md) |
| Your own names for a model and thinking level, and `/fleet:models` to check them | [docs/model-file.md](docs/model-file.md) |
| Tests, local runs and releases | [docs/development.md](docs/development.md) |
| Support for another CLI | [docs/adapters.md](docs/adapters.md) |
| Changes in each release | [CHANGELOG.md](CHANGELOG.md) |
| Bugs and requests | [GitHub issues](https://github.com/kylesnowschwartz/agent-fleet/issues) |

## Credit

Built from [claude-code-subagent-harnesses](https://github.com/SeanLF/claude-code-subagent-harnesses) by Sean Floyd, under the MIT licence in [LICENSE](LICENSE). fleet bundles the [Agent Client Protocol TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) (Apache-2.0) and zod (MIT); their licences are in `relay/THIRD_PARTY_LICENSES`.
