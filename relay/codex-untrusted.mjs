#!/usr/bin/env node
// Runs codex in place of codex itself (codex-acp's CODEX_PATH) for folder, writable or allow-mcp runs, or a read-only run under project
// Codex config. codex-acp marks the working folder trusted in each thread's config; this marks it, and
// every folder above it, untrusted instead, so codex leaves each project .codex folder's config, hooks
// and exec policies switched off. Codex then also skips the project's AGENTS.md files.
// Every line codex-acp writes is one JSON message; one that is not stops the run.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// The requests that open a thread take a config; a thread opened with only a folder gets one.
const OPENS_THREAD = ['thread/start', 'thread/resume', 'thread/fork']

function withAbove(folder) {
  const folders = []
  for (let at = folder; ; at = dirname(at)) {
    folders.push(at)
    if (dirname(at) === at) return folders
  }
}

// Codex looks a folder up by its resolved path first, then as written.
function resolved(folder) {
  try {
    return realpathSync(folder)
  } catch {
    return folder
  }
}

export function untrusted(message) {
  const params = isRecord(message) ? message.params : undefined
  if (!isRecord(params)) return message
  const config = isRecord(params.config) ? params.config : undefined
  const trusted = isRecord(config?.projects) ? Object.keys(config.projects) : []
  const folders = [...trusted, ...(typeof params.cwd === 'string' ? [params.cwd] : [])]
  if (folders.length === 0 || (!config && !OPENS_THREAD.includes(message.method))) return message
  const keys = folders.flatMap((folder) => [...withAbove(folder), ...withAbove(resolved(folder))])
  // A dotted key would set one folder's trust beside the table.
  const kept = Object.entries(config ?? {}).filter(([key]) => !key.startsWith('projects.'))
  const projects = Object.fromEntries(keys.map((key) => [key, { trust_level: 'untrusted' }]))
  return { ...message, params: { ...params, config: { ...Object.fromEntries(kept), projects } } }
}

// Codex can restore the previous turn's workspace on thread/resume even when ACP received no
// additionalDirectories. Replace it with the roots of this invocation. A formerly scoped session
// returning to ordinary mode needs this reset without changing its ordinary project trust.
export function forWorkspace(message, mode, roots) {
  const next = mode === 'reset' ? message : untrusted(message)
  if (!mode || !isRecord(next.params) || !['thread/resume', 'turn/start'].includes(next.method)) return next
  return { ...next, params: { ...next.params, runtimeWorkspaceRoots: roots } }
}

function main() {
  const mode = process.env.FLEET_WORKSPACE
  const roots = [process.cwd(), ...JSON.parse(process.env.RELAY_ADD_DIRS || '[]')]
  const codex = spawn(process.env.FLEET_CODEX || 'codex', process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit'] })
  const stop = (text) => {
    process.stderr.write(`fleet: ${text}\n`)
    codex.kill()
    process.exit(1)
  }
  codex.on('error', (error) => stop(`could not start codex: ${error.message}`))
  codex.on('exit', (code) => process.exit(code ?? 1))
  codex.stdin.on('error', () => {})
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => codex.kill(signal))
  const forward = (line) => {
    if (line.trim() === '') return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return stop('a message for codex was not JSON, so its folder trust could not be checked')
    }
    codex.stdin.write(`${JSON.stringify(forWorkspace(message, mode, roots))}\n`)
  }
  // Split at the newline only: a message's text may hold other characters that end a line.
  let unfinished = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (text) => {
    const lines = `${unfinished}${text}`.split('\n')
    unfinished = lines.pop() ?? ''
    for (const line of lines) forward(line)
  })
  process.stdin.on('end', () => {
    forward(unfinished)
    codex.stdin.end()
  })
}

if (process.argv[1] && resolved(process.argv[1]) === resolved(fileURLToPath(import.meta.url))) main()
