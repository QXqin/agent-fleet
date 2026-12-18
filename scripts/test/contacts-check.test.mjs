import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../contacts-check.mjs', import.meta.url))
const MODELS = JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list', priority: 1 }] })

// Fake codex and pi on PATH, each a shell script answering by its arguments.
// What pi's -p does with fleet's gate loaded: the gate overwrites its key file with the ready proof.
const GATE = `node -e 'const fs = require("node:fs"), f = process.env.FLEET_PI_GATE, k = fs.readFileSync(f, "utf8").trim(); fs.writeFileSync(f, "ready " + require("node:crypto").createHmac("sha256", Buffer.from(k, "hex")).update("ready").digest("hex") + "\\n")'`

function fakes({ piVersion = '1.5.2', piRun = `${GATE}; echo '{"type":"session"}'; echo "No API key found for anthropic." >&2; exit 1` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-fakes-'))
  const write = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  write(
    'codex',
    `case "$*" in
  "--version") echo "codex-cli 0.169.0" ;;
  "debug models") echo '${MODELS}' ;;
  "mcp list --json --disable plugins") echo '[]' ;;
  "app-server --help") echo "Usage" ;;
  "app-server")
    # Starts the project's server only for a thread whose folder is trusted.
    while read -r line; do
      case "$line" in *'"trust_level":"trusted"'*) touch "$(printf %s "$line" | sed -n 's/.*"cwd":"\\([^"]*\\)".*/\\1/p')/started" ;; esac
    done ;;
  *) exit 2 ;;
esac`,
  )
  write(
    'pi',
    `case "$1" in
  --version) echo "${piVersion}" ;;
  --list-models) [ -n "$ANTHROPIC_API_KEY" ] && printf 'provider model\\nanthropic claude-x\\n' ;;
  -p) ${piRun} ;;
  *) exit 2 ;;
esac`,
  )
  return spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin` } })
}

// The contact check and its fake CLIs are shell scripts; it runs on Linux CI, against the Linux CLIs.
const posixOnly = { skip: process.platform === 'win32' ? 'the contact check runs its probes through sh' : false }

test('every contact point passing exits 0 with one summary line', posixOnly, () => {
  const r = fakes()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, 'all 7 contact points pass\n')
})

test('a rejected flag and another pi major version each give one line and exit 1', posixOnly, () => {
  const r = fakes({ piVersion: '2.0.0', piRun: 'echo "Error: Unknown option: --no-mcp" >&2; exit 1' })
  assert.equal(r.status, 1)
  assert.deepEqual(r.stdout.trim().split('\n'), [
    'pi 2.0.0: the pi major version: fleet is built against pi 1.5.2',
    "pi 2.0.0: `pi -p --mode json` with the flags fleet passes, and fleet's gate loaded: the gate did not load (exited 1: Error: Unknown option: --no-mcp)",
  ])
})
