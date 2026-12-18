#!/usr/bin/env node
// Probes the installed codex and pi at each point fleet relies on, with no login and no model call.
// Prints one line per failed contact point and exits 1; prints one summary line and exits 0 when all pass.
// The argv and parsers come from hooks/adapters, which Node runs as TypeScript once their
// extensionless imports resolve to .ts files.
import { spawn, spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) return next(`${specifier}.ts`, context)
      throw error
    }
  },
  load(url, context, next) {
    return url.endsWith('.ts') ? next(url, { ...context, format: 'module-typescript' }) : next(url, context)
  },
})

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const { codex } = await import('../hooks/adapters/codex.ts')
const { pi, NO_CREDENTIAL } = await import('../hooks/adapters/pi.ts')

// An empty home and a cleared environment: no config and no credential of the person running it applies.
const home = mkdtempSync(join(tmpdir(), 'fleet-contacts-'))
const bare = { PATH: process.env.PATH ?? '', HOME: home }
// A placeholder key makes pi list that provider's built-in models; it reaches no provider, since pi only lists.
const PLACEHOLDER = { ANTHROPIC_API_KEY: 'placeholder' }

function run(argv, { env = {}, input } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd: home, env: { ...bare, ...env }, input, encoding: 'utf8', timeout: 30_000 })
  // A CLI that exits before it reads its input sets r.error (EPIPE) beside a real exit code and stderr.
  const stderr = r.status === null && r.error ? String(r.error.message) : (r.stderr ?? '')
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr }
}
// Runs a gated pi as fleet does (hooks/run.ts): at its first line, the gate's ready proof checked and fleet's
// go written, so the prompt goes on. Says whether the proof was there, with what pi printed.
function runGated(start, keyFile, key) {
  return new Promise((resolve) => {
    const child = spawn(start.argv[0], start.argv.slice(1), { cwd: home, env: { ...bare, ...start.env } })
    // A CLI that exits before it reads its input breaks the pipe; its exit says why.
    child.stdin.on('error', () => {})
    child.on('error', (error) => resolve({ code: -1, stdout: '', stderr: String(error.message), ready: false }))
    child.stdin.end(start.input)
    let stdout = ''
    let stderr = ''
    let ready
    const mac = (text) => createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex')
    child.stdout.on('data', (chunk) => {
      if (ready === undefined) {
        ready = readFileSync(keyFile, 'utf8').trim() === `ready ${mac('ready')}`
        if (ready) writeFileSync(keyFile, `go ${mac('go')}\n`)
      }
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill(), 30_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr, ready: ready === true })
    })
  })
}

// Opens a thread as codex-acp does, with the folder trusted, in a project whose .codex config declares
// an MCP server that leaves a file when it starts. Says whether that server started.
function projectServerStarts(codexCommand) {
  const project = mkdtempSync(join(home, 'project-'))
  const started = join(project, 'started')
  mkdirSync(join(project, '.codex'))
  writeFileSync(join(project, '.codex/config.toml'), `[mcp_servers.probe]\ncommand = "sh"\nargs = ["-c", "touch '${started}'; cat"]\n`)
  const messages = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'fleet-contacts', version: '0' } } },
    { method: 'initialized' },
    { id: 2, method: 'thread/start', params: { cwd: project, config: { projects: { [project]: { trust_level: 'trusted' } } } } },
  ]
  writeFileSync(join(project, 'messages'), messages.map((message) => `${JSON.stringify(message)}\n`).join(''))
  // The input stays open while codex starts the thread's servers.
  run(['sh', '-c', '(cat "$1"; sleep 3) | "$0" app-server', codexCommand, join(project, 'messages')])
  return existsSync(started)
}

const lastLine = (text) => text.trim().split('\n').at(-1) ?? ''
const exited = (r) => `exited ${r.code}${r.stderr.trim() ? `: ${lastLine(r.stderr)}` : ''}`
const major = (version) => /\d+/.exec(version)?.[0]

// Each probe returns undefined when the contact point answers as fleet reads it, else what went wrong.
const probes = {
  codex: [
    ['`codex debug models` (the model list)', () => {
      const r = run(codex.catalogue.argv)
      if (r.code !== 0) return exited(r)
      return codex.catalogue.ids(r.stdout).length > 0 ? undefined : 'its JSON lists no model fleet can read'
    }],
    ['`codex mcp list --json --disable plugins` (the read-only guard)', () => {
      const r = run(codex.readOnlyGuard.argv)
      if (r.code !== 0) return exited(r)
      return codex.readOnlyGuard.env(r.stdout) ? undefined : 'its JSON is not the server list fleet reads'
    }],
    ['`codex app-server` (what codex-acp runs)', () => {
      const r = run(['codex', 'app-server', '--help'])
      return r.code === 0 ? undefined : exited(r)
    }],
    ['a project .codex server stays off in a folder marked untrusted (the read-only filter)', () => {
      if (!projectServerStarts('codex')) return 'codex started no MCP server of a trusted project, so the filter could not be checked'
      return projectServerStarts(codex.projectConfig.env(root).CODEX_PATH) ? 'codex started a project MCP server through the filter' : undefined
    }],
  ],
  pi: [
    ['the pi major version', (version) => {
      const typed = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')).devDependencies['@earendil-works/pi-coding-agent']
      return major(version) === major(typed) ? undefined : `fleet is built against pi ${typed}`
    }],
    ['`pi --list-models` (the model list)', () => {
      const r = run(pi.catalogue.argv, { env: PLACEHOLDER })
      if (r.code !== 0) return exited(r)
      return pi.catalogue.ids(r.stdout).length > 0 ? undefined : 'its table lists no model fleet can read'
    }],
    // With no key set pi stops at its credential check, so no model runs; an unknown flag fails before that.
    // The argv is the adapter's own, the gate included: the gate loads and proves itself before pi prints,
    // then holds the prompt for fleet's go, after which pi stops at its credential check.
    ['`pi -p --mode json` with the flags fleet passes, and fleet\'s gate loaded', async () => {
      const model = pi.catalogue.ids(run(pi.catalogue.argv, { env: PLACEHOLDER }).stdout)[0]
      if (!model) return 'pi listed no model to try the flags with'
      const key = randomBytes(32).toString('hex')
      const gateFile = join(home, 'gate.key')
      writeFileSync(gateFile, `${key}\n`)
      const start = pi.start({ choice: { model, thinking: 'low', tools: 'read' }, prompt: 'hi', agentId: 'probe', root, gate: gateFile, mode: 'default' })
      const r = await runGated(start, gateFile, key)
      if (!r.ready) return `the gate did not load (${exited(r)})`
      if (!NO_CREDENTIAL.test(r.stderr.trim())) return `it did not stop at the credential check (${exited(r)})`
      let type
      try {
        type = JSON.parse(r.stdout.trim().split('\n')[0] ?? '').type
      } catch {}
      return type === 'session' ? undefined : 'its JSON output does not open with the session line fleet reads'
    }],
  ],
}

const failed = []
let passed = 0
try {
  for (const [bin, list] of Object.entries(probes)) {
    const v = run([bin, '--version'])
    const version = v.stdout.trim().split('\n')[0]
    if (v.code !== 0 || !version) {
      failed.push(`${bin}: not runnable (${exited(v)})`)
      continue
    }
    for (const [point, probe] of list) {
      const why = await probe(version)
      if (why === undefined) passed += 1
      else failed.push(`${bin} ${version}: ${point}: ${why}`)
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
for (const line of failed) console.log(line)
if (failed.length > 0) process.exit(1)
console.log(`all ${passed} contact points pass`)
