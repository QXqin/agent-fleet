# Development

`package.json` pins pnpm 12.15.0. Where corepack's pnpm shim fails, `npx -y pnpm@12.15.0 <script>` runs the same version.

```
pnpm install
pnpm typecheck   # needs Claude Code's mod typings in .claude-plugin/types/
pnpm lint        # Biome: format and lint
pnpm test        # claude plugin test . ; give it a throwaway HOME
pnpm test:relay  # the relay against a fake ACP agent, and each harness's agent file
pnpm test:mcp    # the step server
pnpm test:pi      # pi's gate: on pi's events, and in a real pi run against a local stand-in model (needs pi on PATH; skipped otherwise)
pnpm test:scripts  # the model file check against recorded list output
pnpm types:check   # the typings match the installed claude
node scripts/contacts-check.mjs   # the installed codex and pi still answer as fleet reads them
```

`scripts/contacts-check.mjs` probes each point where fleet relies on another party's format: `codex debug models`, `codex mcp list --json --disable plugins`, `codex app-server`, a project `.codex` MCP server that stays off behind `relay/codex-untrusted.mjs`, `pi --list-models`, every flag fleet passes to `pi -p --mode json` with the session line and the missing-credential line it prints, and a pi major version matching the one in `package.json`. It runs in an empty home with a cleared environment, needs no login and makes no model call, and takes the argv and parsers from `hooks/adapters/`. It prints one line per failed contact point and exits 1. Run it with `node`, not through pnpm: pnpm puts the type-only pi in `node_modules/.bin` ahead of the installed one.

`.github/workflows/contacts.yml` runs on each push to `main`, on each pull request, daily, and by hand from the Actions tab. It installs the newest Claude Code, Codex CLI and pi, prints their versions, then runs the contact check and every test suite but `typecheck`, which needs the typings only an interactive session writes. It uses no secrets; GitHub's own notification reports a failed run.

To run the plugin from this folder, start `claude --plugin-dir .` here. For that session it takes the place of the installed copy, and Claude Code reloads the hooks module when a file changes, so a change needs no version bump and no reinstall. A release is needed only to update the copy that other sessions install.

The typings in `.claude-plugin/types/` are ignored by Git; Claude Code writes them for the running build when it loads the plugin with `--plugin-dir`. `claude plugin validate --strict .` does not pass on this checkout: it reports type errors for the dependencies when `node_modules` is absent, and a digest error when it is present.

How the parts fit:

- `relay/relay.mjs` is a committed bundle of `relay/src/relay.mts`, which drives an ACP agent and prints its updates as lines. Run `pnpm build:relay` after changing `relay/src/` or the ACP SDK version, and commit the result.
- `pi-extension/gate.ts` is the pi extension every pi run loads: it holds the run's task until fleet's go (the start handshake), lets a tool other than read, grep, find and ls run only under a write marker, and delivers messages to a running agent from its inbox file, judging each as it is read. `hooks/gate.ts` is fleet's side.
- `relay/codex-untrusted.mjs` runs Codex for a read-only run under a project `.codex` folder: it stands between codex-acp and `codex app-server` and marks the working folder, and each folder above it, untrusted in every thread's config.
- `relay/codex-acp/` is the lockfile codex-acp installs from; `hooks/install.ts` runs the install.
- `hooks/acp/` is the generic ACP client; `pnpm lint` fails if it imports anything outside its folder.
- `hooks/record.ts` keeps one record per agent in Claude Code's store, so an agent continued in a new process keeps its session, mode and last answer.
- Codex's tool calls reach Claude Code as calls to the MCP tool `step` (`mcp/step.mts`), which runs nothing: fleet answers each with what Codex reported.
- `relay/checks/` holds live checks to run by hand against a real ACP agent. After a change of the codex-acp version, run `relay/checks/untrusted-check.sh <model> -- node <codex-acp entry>`: it proves that codex-acp still sends folder trust where `relay/codex-untrusted.mjs` replaces it. It needs a Codex login, so the contact check cannot run it.

## Release

The plugin version sits in `.claude-plugin/plugin.json` and in the `fleet` entry of `.claude-plugin/marketplace.json`.

1. `pnpm bump-version patch` (or `minor`, `major`, or an exact version such as `0.8.0`) sets it in both files.
2. `pnpm check-version` exits nonzero when the files carry different versions.
3. Commit as `chore: release <version>`.
