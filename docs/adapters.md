# Adding an adapter

Every capability fleet offers for one harness works for every other harness; `AGENTS.md` lists what that covers. When a harness cannot support a capability, the page under `docs/` that covers it states that limit.

A harness is added one of two ways:

- **It speaks the Agent Client Protocol (ACP)**, through an npm adapter package or from its own binary. It runs behind `relay/relay.mjs`, and `hooks/acp/` does the parsing. `hooks/adapters/codex.ts` is the worked example.
- **It has its own output format**, such as a JSON line stream. Its own command runs directly, and the adapter parses its lines into fleet's events (`Norm` in `hooks/acp/norm.ts`) and takes messages to a running agent its own way. `hooks/adapters/pi.ts` is the worked example: `pi --mode json`, and the `pi-extension/gate.ts` extension that reads the inbox file.

Steps:

1. **Lock the ACP package (ACP over npm only).** Create `relay/<name>-acp/package.json` naming the package, and run `npm install --package-lock-only` there to write `package-lock.json`. `relay/codex-acp/` is the example.
2. **Write the adapter.** Create `hooks/adapters/<name>.ts` exporting `const <name> = { ... } as const satisfies Adapter`. The fields of `Adapter` (`hooks/adapter.ts`):

   | Field | What it is for |
   | --- | --- |
   | `name` | The agent type's suffix: `fleet:<name>` |
   | `bin` | The CLI that must be on PATH at session start for the agent type to register |
   | `about` | The first sentence of the agent type's description |
   | `catalogue` | The command that lists models, and `ids()` to parse its output; optional `sizes()` gives each id's context window and maximum output when the list has them |
   | `tiers` | Optional: tier words a `model:` line may give, each with what it is for, and `belongs()` to say whether a model id is in a tier; a tier picks the first matching id in `catalogue` order; `default` names the tier a first message with no model line runs, before the harness's own default |
   | `tools` | The values a `tools:` line may take, each with one sentence on what the worker can do under it; the first is the read-only one |
   | `toolsPerMessage` | Optional: the `tools` value of a message with no tools line. With it a tools line holds for its own message only and is never stored; without it a tools line carries over and no line gets everything the harness allows. A harness that nothing but its tool list keeps to the project, such as pi, names its read-only value. Naming one commits the harness to fleet's gate protocol: `start()` gets the run's key file in `gate` and must load an extension that proves itself in that file, holds the task until fleet's go, judges each message's marker, and reads the inbox itself (`pi-extension/gate.ts`) |
   | `thinking` | The values a `thinking:` line may take; empty refuses the line |
   | `usageReports` | What a usage event counts: `each-call`, the tokens of one model call, which fleet sums; or `context-size`, the session's context so far, which fleet does not sum |
   | `modelRefused()` | Optional: given the resolved model value, why it cannot run; the message is refused with that text |
   | `projectConfig` | Optional: a project folder the harness loads code from, and `env()`, the environment that keeps it from loading; a read-only run under such a folder runs with that environment |
   | `readOnlyGuard` | Optional: a command run in the root folder before a read-only run, whose output gives the environment that makes it safe |
   | `workerNote()` | Optional: a short text, given whether the run is read-only and whether its project config is kept from loading, put before the first prompt of an agent's harness session; without it the prompt goes unchanged |
   | `allowsUnasked()` | Optional: a permission question fleet allows once itself, without asking the person; without it every question is asked. Never used for a run with a `folder:` or `writable:` line, where fleet refuses every git request unasked |
   | `writableFolders` | Optional, `true`: the harness's sandbox takes more writable folders (a `writable:` line) and keeps the `.git` at the top of each read-only. `start()` then gets them, checked, in `writable`; an ACP harness passes them to `acpStart()`, which hands them to the agent as the session's `additionalDirectories`, and the relay fails the run if the agent does not offer them. Without it the line is ignored and the answer says so |
   | `relay` | `{}` without an npm package; in the npm case, `install` with the folder name, package, lockfile paths from step 1, and entry script |
   | `start()` | The command a run spawns. ACP: call `acpStart()` from `hooks/acp/spec.ts` with an `AcpSpec` that maps permission modes to the agent's modes; `installed` is the entry script in the npm case. fleet starts the command in the agent's `folder:` when it has one Own format: the harness's own argv, with the prompt as `input` |
   | `events()` | The line parser. ACP: return `relayEvents()` from `hooks/acp/events.ts`. Own format: a parser of its own |
   | `failure()` | Optional: turns a known exit and stderr into a plain message |

3. **Register it.** Add it to `HARNESSES` in `hooks/harnesses.ts`.
4. **Declare its agent file.** Create `agents/<name>.md` with `name: <name>` and a `description` in its front matter, as `agents/codex.md` does. `pnpm test:relay` fails for a registered harness without one.
5. **Test it.** Create `tests/adapters/<name>.test.ts`, modelled on `tests/adapters/codex.test.ts` (an npm install, the relay's output lines and the read-only guard), `tests/adapters/no-install.test.ts` (a binary that speaks ACP) or `tests/adapters/pi.test.ts` (its own format). If the install folder names a version, derive it from the pinned package file as `hooks/install.ts` does, and add a check like `relay/test/codex-acp-pin.test.mjs` that the lockfile matches that file.
6. **Prove it.** Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm test:relay`. For an ACP agent, run the live relay checks against the real agent: `RELAY_STEER=steering relay/checks/check.sh <workdir> <model> <bad-model> -- <agent command>` (`RELAY_STEER=prompt` for an agent without the steering extension). For its own format, run its real command once and feed the lines through `events()`.

Not covered by these steps: the `codexAcp` setting (`.claude-plugin/plugin.json`, read in `hooks/register.ts`) applies only to Codex, and the shared test helpers in `tests/helpers.ts` fake a Codex agent.
