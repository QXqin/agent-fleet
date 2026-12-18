// The gate in a real pi run: the installed pi CLI, its own agent loop and tool dispatch, fleet's gate, and a
// local server in place of a model, answering each request from a script. A probe extension
// (fixtures/probe.ts) adds tools that only record that they ran, and records the events the tests order.
// pi runs with its own config folder and no extensions, skills or MCP of the person's. The test plays fleet:
// the key, the handshake and the inbox, as hooks/run.ts and hooks/steer.ts do. Skipped where pi is not on PATH.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { goProof, randomHex, readyProof, writeMarker } from '../../hooks/gate.ts'

const WINDOWS = process.platform === 'win32'
// The pi a person installs, not the one package.json pins for its types, which pnpm run puts first on PATH
// and which is no working CLI.
const PATH_KEY = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
const SEARCH = {
  ...process.env,
  [PATH_KEY]: (process.env[PATH_KEY] ?? '')
    .split(delimiter)
    .filter((dir) => !/node_modules[\\/]\.bin/.test(dir))
    .join(delimiter),
}
const found = spawnSync(WINDOWS ? 'where' : 'sh', WINDOWS ? ['pi'] : ['-c', 'command -v pi'], { encoding: 'utf8', env: SEARCH })
const hasPi = found.status === 0
const piOnly = { skip: hasPi ? false : 'pi is not on PATH' }
const GATE = fileURLToPath(new URL('../gate.ts', import.meta.url))
const PROBE = fileURLToPath(new URL('./fixtures/probe.ts', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Waits for what a test expects pi to have done, and fails, rather than hangs, when pi exits or never does it.
async function until(done, what, ended, ms = 30_000) {
  for (const end = Date.now() + ms; !done(); await sleep(20))
    if (ended() || Date.now() > end) throw new Error(`pi never ${what}${ended() ? ' (it exited)' : ''}`)
}

// One OpenAI chat-completions stream: text, then tool calls, or text alone.
function streamOf(res, { text = '', tools = [] }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (choice) =>
    res.write(
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [{ index: 0, ...choice }] })}\n\n`,
    )
  if (text) send({ delta: { role: 'assistant', content: text } })
  for (const [i, name] of tools.entries())
    send({ delta: { tool_calls: [{ index: i, id: `call_${name}_${i}`, type: 'function', function: { name, arguments: '{}' } }] } })

  send({ delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' })
  res.write(
    `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  )
  res.end('data: [DONE]\n\n')
}

// Runs pi once under the gate. answers: one async function per model request, given the response, in order.
// prompt: the task (marked when write). during(run): what the test does while pi runs. go: write the go
// proof, or 'broken' to put a folder where the key file was, which no read can take as a go. session: keep
// pi's session file, to read back.
async function runPi({
  answers,
  prompt,
  write = false,
  order = [GATE, PROBE],
  during = async () => {},
  go = true,
  waitMs = 20_000,
  session = false,
}) {
  let requests = 0
  // Every model request's body, as the provider would get it.
  const bodies = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(body)
    const answer = answers[requests] ?? (async (r) => streamOf(r, { text: 'done' }))
    requests += 1
    await answer(res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'fleet-gate-pi-'))
  const key = randomHex(32)
  const file = join(dir, 'pi-a1.key')
  const inbox = join(dir, 'inbox.jsonl')
  const log = join(dir, 'probe.jsonl')
  writeFileSync(file, `${key}\n`)
  writeFileSync(inbox, '')
  writeFileSync(log, '')
  const env = {
    ...SEARCH,
    FLEET_PI_GATE: file,
    PI_INBOX: inbox,
    PROBE_LOG: log,
    PROBE_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    PROBE_NEST_GO: join(dir, 'nest-go'),
    FLEET_PI_GATE_WAIT_MS: String(waitMs),
  }
  const sessions = join(dir, 'sessions')
  const args = ['-p', '--mode', 'json', '--agent-dir', join(dir, 'agent'), '-ne', '-ns', '-np', '--no-mcp']
  args.push(...(session ? ['--session-dir', sessions] : ['--no-session']))
  for (const path of order) args.push('-e', path)
  args.push('--model', 'fleettest/probe')
  const pi = spawn(WINDOWS ? 'pi.cmd' : 'pi', args, { cwd: dir, env, shell: WINDOWS, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const marked = write ? `${await writeMarker({ key })}\n${prompt}` : prompt
  pi.stdin.end(marked)
  let stdout = ''
  let stderr = ''
  let proofAtFirstLine
  const first = new Promise((resolve) => {
    pi.stdout.on('data', (chunk) => {
      if (!stdout) resolve()
      stdout += chunk
    })
  })
  pi.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  let over = false
  const exited = new Promise((resolve) => pi.on('exit', resolve)).then((code) => {
    over = true
    return code
  })
  const handshake = (async () => {
    await Promise.race([first, exited])
    proofAtFirstLine = readFileSync(file, 'utf8').trim()
    if (proofAtFirstLine !== `ready ${await readyProof(key)}`) return
    if (go === 'broken') {
      rmSync(file)
      mkdirSync(file)
    } else if (go) writeFileSync(file, `${await goProof(key)}\n`)
  })()
  const steer = async (text) => {
    const line = text.startsWith('write:') ? `${await writeMarker({ key })}\n${text.slice(6)}` : text
    appendFileSync(inbox, `${JSON.stringify(line)}\n`)
  }
  const nestGo = () => writeFileSync(env.PROBE_NEST_GO, '')
  const logged = () => readFileSync(log, 'utf8')
  const ended = () => over
  const duringDone = during({ steer, nestGo, logged, ended })
  let timer
  const code = await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 90_000, 'timeout')))])
  clearTimeout(timer)
  if (code === 'timeout') pi.kill()
  await handshake
  await duringDone
  server.close()
  const events = readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const stored = session
    ? readdirSync(sessions, { recursive: true })
        .filter((name) => String(name).endsWith('.jsonl'))
        .map((name) => readFileSync(join(sessions, String(name)), 'utf8'))
        .join('\n')
    : ''
  return { code, stdout, stderr, events, proofAtFirstLine, key, requests, bodies, stored }
}

// The model's answer to the first request, held until the test has steered: it then plans the given tools.
const heldUntil = (signal, tools) => async (res) => {
  await signal
  streamOf(res, { text: 'Writing now.', tools })
}

test('a read-only steer read from the inbox blocks the write the model planned before it saw the steer', piOnly, async () => {
  let steered
  const signal = new Promise((resolve) => {
    steered = resolve
  })
  const r = await runPi({
    write: true,
    prompt: 'write two files',
    answers: [heldUntil(signal, ['probe_write', 'probe_write'])],
    during: async ({ steer, logged, ended }) => {
      // While the model is still answering the first request: the prompt has started.
      await until(() => logged().includes('"user"'), 'started the prompt', ended)
      await sleep(300)
      await steer('only look, do not write')
      await sleep(400)
      steered()
    },
  })
  assert.equal(r.code, 0, r.stderr)
  const ends = r.events.filter((e) => e.end === 'probe_write')
  assert.equal(ends.length, 2, JSON.stringify(r.events))
  for (const end of ends) {
    assert.equal(end.error, true)
    assert.match(end.text, /fleet blocked this tool/)
  }
  assert.ok(!r.events.some((e) => e.ran === 'probe_write'), 'a blocked probe_write ran')
  // Blocked before pi even started the steer as a user message.
  const steerStart = r.events.findIndex((e) => e.user === 'only look, do not write')
  assert.ok(steerStart === -1 || steerStart > r.events.findIndex((e) => e.end === 'probe_write'), JSON.stringify(r.events))
})

test(
  'a marked prompt may write, and a steer that arrives while a tool runs blocks the calls that tool makes after it',
  piOnly,
  async () => {
    const r = await runPi({
      write: true,
      prompt: 'write, then nest',
      answers: [async (res) => streamOf(res, { tools: ['probe_write'] }), async (res) => streamOf(res, { tools: ['probe_outer'] })],
      during: async ({ steer, nestGo, logged, ended }) => {
        // probe_outer runs, and waits: the steer comes in meanwhile, then it calls probe_write.
        await until(() => logged().includes('"ran":"probe_outer"'), 'ran probe_outer', ended)
        await steer('read only from here')
        await sleep(400)
        nestGo()
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(
      r.events.some((e) => e.ran === 'probe_write'),
      `the marked prompt's write did not run: ${JSON.stringify(r.events)}`,
    )
    assert.ok(
      r.events.some((e) => e.nested === 'blocked'),
      JSON.stringify(r.events),
    )
  },
)

test('the gate blocks a tool by its exact name: one named Read is not read', piOnly, async () => {
  const r = await runPi({ prompt: 'look', answers: [async (res) => streamOf(res, { tools: ['Read'] })] })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.events.filter((e) => e.end === 'Read').map((e) => e.error),
    [true],
  )
  assert.ok(!r.events.some((e) => e.ran === 'Read'))
})

test('an extension loaded before the gate does not open what the gate blocks', piOnly, async () => {
  const r = await runPi({ prompt: 'look', order: [PROBE, GATE], answers: [async (res) => streamOf(res, { tools: ['probe_write'] })] })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.some((e) => e.end === 'probe_write' && e.error))
  assert.ok(!r.events.some((e) => e.ran === 'probe_write'))
})

test('the handshake in a real pi: ready at its first line, and with no go no model request and no tool runs', piOnly, async () => {
  const r = await runPi({
    prompt: 'write it',
    write: true,
    go: false,
    waitMs: 3000,
    answers: [async (res) => streamOf(res, { tools: ['probe_write'] })],
  })
  assert.equal(r.proofAtFirstLine, `ready ${await readyProof(r.key)}`)
  assert.equal(r.requests, 0, 'the model was asked before the go')
  assert.ok(!r.events.some((e) => e.ran), JSON.stringify(r.events))
})

test('a key file no read can take as a go: the prompt is dropped, no model request, no tool runs', piOnly, async () => {
  const r = await runPi({
    prompt: 'write it',
    write: true,
    go: 'broken',
    waitMs: 1500,
    answers: [async (res) => streamOf(res, { tools: ['probe_write'] })],
  })
  assert.equal(r.proofAtFirstLine, `ready ${await readyProof(r.key)}`)
  assert.equal(r.requests, 0, 'the model was asked with no go')
  assert.ok(!r.events.some((e) => e.ran), JSON.stringify(r.events))
  assert.match(r.stderr, /fleet gate: the task did not start/)
})

test('the marker opens writing but never reaches the model, the provider or the session file', piOnly, async () => {
  let steered
  const signal = new Promise((resolve) => {
    steered = resolve
  })
  const r = await runPi({
    write: true,
    session: true,
    prompt: 'write the first file',
    answers: [heldUntil(signal, ['probe_write']), async (res) => streamOf(res, { tools: ['probe_write'] })],
    during: async ({ steer, logged, ended }) => {
      await until(() => logged().includes('"user"'), 'started the prompt', ended)
      await steer('write:and the second one')
      await sleep(300)
      steered()
    },
  })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.events.filter((e) => e.ran === 'probe_write').length, 2, JSON.stringify(r.events))
  assert.ok(r.bodies.length >= 2, `${r.bodies.length} model requests`)
  for (const body of r.bodies) assert.ok(!body.includes('fleet-gate: write'), body)
  const last = r.bodies.at(-1)
  assert.ok(last.includes('write the first file') && last.includes('and the second one'), last)
  assert.ok(r.stored.includes('write the first file') && r.stored.includes('and the second one'), r.stored)
  assert.ok(!r.stored.includes('fleet-gate: write'), r.stored)
  assert.ok(!r.stdout.includes('fleet-gate: write'), 'pi printed the marker')
})
