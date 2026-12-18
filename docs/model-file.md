# Model file

`~/.claude/agent-fleet/models.json` is optional. It names model combinations for each harness, picked with a `model: <name>` line.

| Field | What it is |
| --- | --- |
| `<harness>` | A top-level key: `codex` or `pi` |
| `<harness>.models.<name>` | One combination; a name has only letters, digits, `_`, `-` and `.` |
| `model` | Required: a model id or `provider/id`, or for Codex a tier word, read as a `model:` line reads it |
| `thinking` | Optional: one of the harness's `thinking:` levels |
| `about` | Optional: what the combination is for, shown in the agent description; without it the description shows `model` |
| `<harness>.default` | Optional: the name a first message with no model line runs |

```json
{
  "pi": {
    "default": "fast",
    "models": {
      "fast": { "model": "google/gemini-2.5-flash", "thinking": "low", "about": "quick lookups and easy edits" },
      "deep": { "model": "google/gemini-2.5-pro", "thinking": "high" }
    }
  },
  "codex": { "models": { "review": { "model": "astra", "thinking": "high" } } }
}
```

A `model:` line's value is a name from the file first, then a tier word, then a model id. A combination's `thinking` applies unless the prompt has its own `thinking:` line. A first message with no model line runs the file's default, then the default tier, then the harness's own default. fleet reads the file at session start and again at each agent start, so a new or changed name works at the next agent start without a restart. The list of names in the agent type's description is from session start; a restart refreshes it. An invalid part (bad JSON, an unknown harness, a bad name, a missing `model`, a `thinking` level the harness does not take, a `default` that names no entry) is skipped, the rest is kept, and fleet logs one line per skipped part when it reads a changed file.

## A default model

With no model line, a first message runs the harness's `default` name from this file, before the Codex default tier (the newest listed `sol` model) and before the harness's own default. To make Codex run `gpt-6.3-astra` unless a prompt names another model, name it as the Codex default:

```json
{
  "codex": {
    "default": "main",
    "models": { "main": { "model": "gpt-6.3-astra", "thinking": "high", "about": "the default for every Codex worker" } }
  }
}
```

- A literal id, not the tier word `astra`, keeps the default on that model when Codex lists a newer `astra` one.
- `thinking` is optional; without it the run takes Codex's own reasoning effort.
- The name works at the next agent start. The `No model line: main.` text in the agent type's description shows after a restart.
- Check it with `/fleet:models`, which reports a name whose id Codex no longer lists.

## Model file check

At session start, at most once a day per harness, fleet compares the file's ids with the model list it already fetches in the background, and logs one line naming each name whose id the harness no longer lists; an id on a provider the harness does not list at all (pi lists only providers it has a credential for; Codex lists only its default provider, so it lists no `provider/id`) is not reported. It records the time in `~/.claude/agent-fleet/models-checked.json` and stays silent when a harness cannot list its models.

When the harness's cached model list is not empty, the agent type's description leaves out each name whose id that list lacks, by the same rule. A run that names one still goes to the harness.

## Model sizes in the description

`pi --list-models` prints each model's context window and maximum output, in tokens. fleet keeps both from the list it fetches in the background at session start. In the pi agent type's description, a name whose `model` is an id in that list shows them before its `about` text:

```
kimi (1M context, 16K output; the first choice on Bedrock)
```

- A size is rounded down: to a whole number from 10 up (`65.5K` shows as `65K`), and to one decimal below 10.
- A name shows no size when the list lacks its `model`: pi lists only providers it has a credential for, and a part of an id that pi resolves to a listed model is not an id in the list. fleet never estimates a size.
- The sizes are those of the last list fetched before the session started, so the first session after pi gains a provider shows none for it.
- A Codex name or tier word shows no size: `codex debug models` gives none.
- Text in `about` is shown as written, so a size typed there appears beside the listed one.

`/fleet:models` runs `node scripts/models-check.mjs`, shows the differences, and edits the model file only for the changes you choose. The script alone changes no file. For each harness in the model file whose CLI is on PATH, it runs the harness's model list command (`pi --list-models`, `codex debug models`) and reports:

- names whose model is not in the list (a Codex tier word is not checked);
- other listed models of the same provider and family that no name uses, where the family is the model id with each version number replaced by `#` (`gemini-3.7-flash` and `gemini-3.8-flash` are both `gemini-#-flash`); the check does not say which is newer;
- names with a `thinking` level on a model the list marks as having no thinking support;
- providers in the list that no name uses;
- harnesses it skipped, and why.

It prints JSON, or plain lines with `--text`. `--file <path>` reads another model file. It exits 0 when it ran, differences or not, and 2 for a bad argument or an unreadable or invalid model file.
