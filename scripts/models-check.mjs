#!/usr/bin/env node
// Compares the model file's names with each harness's live model list. Read-only: it writes no file.
// The list commands and their parsing mirror `catalogue` in hooks/adapters/pi.ts and hooks/adapters/codex.ts.
import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `usage: node scripts/models-check.mjs [--file <models.json>] [--text] [--list <harness>=<file>]...
  --file   the model file (default ~/.claude/agent-fleet/models.json)
  --text   print plain lines instead of JSON
  --list   read a harness's model list output from a file instead of running its CLI`

const CODEX_TIERS = ['luna', 'terra', 'sol', 'astra']

// Each harness: the list command, and its output as [{ id, provider, thinking }].
export const HARNESSES = {
  pi: {
    argv: ['pi', '--list-models'],
    parse: (stdout) =>
      stdout
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((cells) => cells.length >= 2)
        .map(([provider, model, , , thinking]) => ({ id: `${provider}/${model}`, provider, thinking: thinking === 'yes' })),
  },
  codex: {
    argv: ['codex', 'debug', 'models'],
    parse: (stdout) => {
      const { models } = JSON.parse(stdout)
      return (models ?? [])
        .filter((m) => m.visibility === 'list' && typeof m.slug === 'string')
        .map((m) => ({ id: m.slug, provider: null, thinking: (m.supported_reasoning_levels ?? []).length > 0 }))
    },
  },
}

// A family is the model part of an id with every version number (digits, with dots) replaced by "#":
// google/gemini-3.7-flash and google/gemini-3.8-flash share the family gemini-#-flash.
export function familyOf(id) {
  const model = id.includes('/') ? id.slice(id.indexOf('/') + 1) : id
  return model.replace(/\d+(\.\d+)*/g, '#')
}
const providerOf = (id) => (id.includes('/') ? id.slice(0, id.indexOf('/')) : null)

// One harness's report from its model file entry and its parsed live list.
export function compare(harness, entry, listed) {
  const names = Object.entries(entry?.models ?? {}).filter(([, n]) => n && typeof n.model === 'string')
  const byId = new Map(listed.map((m) => [m.id, m]))
  const used = new Set(names.map(([, n]) => n.model))
  const isTier = (model) => harness === 'codex' && CODEX_TIERS.includes(model)
  const notListed = []
  const sameFamily = []
  const thinkingUnsupported = []
  for (const [name, n] of names) {
    if (isTier(n.model)) continue
    const live = byId.get(n.model)
    if (!live) notListed.push({ name, model: n.model })
    if (live && n.thinking && n.thinking !== 'off' && !live.thinking)
      thinkingUnsupported.push({ name, model: n.model, thinking: n.thinking })
    const family = familyOf(n.model)
    const others = listed
      .filter((m) => m.provider === providerOf(n.model) && familyOf(m.id) === family && !used.has(m.id))
      .map((m) => m.id)
    if (others.length) sameFamily.push({ name, model: n.model, family, others })
  }
  const usedProviders = new Set([...used].map(providerOf))
  const unusedProviders = [...new Set(listed.map((m) => m.provider).filter((p) => p && !usedProviders.has(p)))]
  return { harness, notListed, sameFamily, thinkingUnsupported, unusedProviders }
}

// The file a command name runs, searched on PATH as a shell would, with no shell: on Windows also each
// PATHEXT extension (pi.cmd, codex.exe). undefined when PATH has none.
export function whichOf(command, env = process.env, platform = process.platform) {
  const windows = platform === 'win32'
  const path = (windows ? (env.Path ?? env.PATH) : env.PATH) ?? ''
  // PATHEXT is upper case and Windows names match in any case; the lower-case name goes first, as files are named.
  const listed = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : []
  const exts = ['', ...new Set(listed.flatMap((ext) => [ext.toLowerCase(), ext]))]
  // Windows lets a PATH entry be quoted ("C:\Program Files\x"); the quotes are not part of the folder.
  const dirs = path
    .split(windows ? ';' : delimiter)
    .map((dir) => (windows ? dir.replace(/^"(.*)"$/, '$1') : dir))
    .filter(Boolean)
  for (const dir of dirs)
    for (const ext of exts) {
      const file = join(dir, `${command}${ext}`)
      try {
        // Windows runs no file without an extension; elsewhere a file must be executable to run.
        if (statSync(file).isFile() && (windows ? ext !== '' : isExecutable(file))) return file
      } catch {}
    }
  return undefined
}

// Executable by this user, not merely by someone: the mode's x bits can belong to another owner or group.
function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Runs a listed command and returns its stdout. A Windows .cmd or .bat runs only through cmd.exe;
// the arguments are this script's own constants, so no person's text reaches that shell.
function listOutput(file, args) {
  const shell = /\.(cmd|bat)$/i.test(extname(file))
  return execFileSync(shell ? `"${file}"` : file, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 60_000,
    shell,
    windowsHide: true,
  })
}

export function check(file, lists = {}) {
  const harnesses = []
  const skipped = []
  for (const [harness, entry] of Object.entries(file)) {
    const known = HARNESSES[harness]
    if (!known) {
      skipped.push({ harness, why: 'fleet has no harness of that name' })
      continue
    }
    let stdout
    const file = lists[harness] === undefined ? whichOf(known.argv[0]) : undefined
    if (lists[harness] !== undefined) stdout = lists[harness]
    else if (file === undefined) {
      skipped.push({ harness, why: `${known.argv[0]} is not on PATH` })
      continue
    } else {
      try {
        stdout = listOutput(file, known.argv.slice(1))
      } catch {
        skipped.push({ harness, why: `${known.argv.join(' ')} failed` })
        continue
      }
    }
    let listed
    try {
      listed = known.parse(stdout)
    } catch {
      listed = []
    }
    if (!listed.length) {
      skipped.push({ harness, why: `${known.argv.join(' ')} listed no models` })
      continue
    }
    harnesses.push(compare(harness, entry, listed))
  }
  return { harnesses, skipped }
}

export function toText({ harnesses, skipped }) {
  const out = []
  for (const h of harnesses) {
    out.push(`${h.harness}:`)
    for (const n of h.notListed) out.push(`  not listed: ${n.name} -> ${n.model}`)
    for (const n of h.sameFamily) out.push(`  same family as ${n.name} (${n.model}), unused: ${n.others.join(', ')}`)
    for (const n of h.thinkingUnsupported)
      out.push(`  thinking set but not supported: ${n.name} -> ${n.model} (thinking ${n.thinking})`)
    if (h.unusedProviders.length) out.push(`  providers no name uses: ${h.unusedProviders.join(', ')}`)
    if (out.at(-1) === `${h.harness}:`) out.push('  no differences')
  }
  for (const s of skipped) out.push(`skipped ${s.harness}: ${s.why}`)
  return out.join('\n')
}

function main(argv) {
  let path = join(homedir(), '.claude/agent-fleet/models.json')
  let text = false
  const lists = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--text') text = true
    else if (arg === '--file' && argv[i + 1]) path = argv[++i]
    else if (arg === '--list' && /^[a-z]+=.+/.test(argv[i + 1] ?? '')) {
      const [harness, ...rest] = argv[++i].split('=')
      try {
        lists[harness] = readFileSync(rest.join('='), 'utf8')
      } catch {
        return fail(`cannot read the --list file for ${harness}`)
      }
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`)
      return 0
    } else return fail(`unknown or incomplete argument: ${arg}`)
  }
  let file
  try {
    file = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fail(`cannot read ${path} as JSON`, false)
  }
  if (!file || typeof file !== 'object' || Array.isArray(file)) return fail(`${path} is not a JSON object`, false)
  const report = check(file, lists)
  process.stdout.write(`${text ? toText(report) : JSON.stringify(report, null, 2)}\n`)
  return 0
}

function fail(message, usage = true) {
  process.stderr.write(`models-check: ${message}\n${usage ? `${USAGE}\n` : ''}`)
  return 2
}

// The plugin folder can sit behind a symlink, so both paths are resolved before they are compared.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2))
