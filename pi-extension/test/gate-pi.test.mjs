// The gate in a real pi run: the installed pi CLI, its own agent loop and tool dispatch, fleet's gate, and a
// local server in place of a model, answering each request from a script. pi runs as fleet runs it, with its
// built-in tools alone (--tools, --no-mcp), its own config folder, and no extensions, skills or MCP of the
// person's. A probe extension (fixtures/probe.ts) supplies the model provider, tools of its own (which fleet
// does not offer), a hold point, and a record of the events the tests order. The tools write only in each
// run's own temporary folder. The test plays fleet: the key, the handshake and the inbox, as hooks/run.ts and
// hooks/steer.ts do. Skipped where pi is not on PATH.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BUILT_IN_TOOLS, goProof, randomHex, readyProof, writeMarker } from '../../hooks/gate.ts'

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
// The tool flags fleet passes pi (hooks/adapters/pi.ts).
const FLEET_TOOLS = ['--tools', BUILT_IN_TOOLS.join(','), '--no-mcp']
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Waits for what a test expects pi to have done, and fails, rather than hangs, when pi exits or never does it.
async function until(done, what, ended, ms = 30_000) {
  for (const end = Date.now() + ms; !done(); await sleep(20))
    if (ended() || Date.now() > end) throw new Error(`pi never ${what}${ended() ? ' (it exited)' : ''}`)
}

// One OpenAI chat-completions stream: text, then tool calls, or text alone. A call is a tool name, or
// [name, arguments].
function streamOf(res, { text = '', tools = [] }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (choice) =>
    res.write(
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [{ index: 0, ...choice }] })}\n\n`,
    )
  if (text) send({ delta: { role: 'assistant', content: text } })
  for (const [i, call] of tools.entries()) {
    const [name, args = {}] = Array.isArray(call) ? call : [call]
    send({
      delta: { tool_calls: [{ index: i, id: `call_${name}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    })
  }
  send({ delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' })
  res.write(
    `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  )
  res.end('data: [DONE]\n\n')
}
const answer = (tools) => async (res) => streamOf(res, { tools })

// Runs pi once, as fleet runs it. answers: one async function per model request, given the response, in
// order. prompt: the task (marked when write). during(run): what the test does while pi runs. go: write the
// go proof, or 'broken' to put a folder where the key file was, which no read can take as a go. gate: false
// runs pi's own tools with no gate, to compare. settings: pi's settings.json. session: keep pi's session file.
// probeEnv: switches for the probe. order: the -e extensions, in load order.
async function runPi({
  answers,
  prompt,
  write = false,
  gate = true,
  order = gate ? [GATE, PROBE] : [PROBE],
  during = async () => {},
  go = true,
  waitMs = 20_000,
  session = false,
  settings,
  probeEnv = {},
}) {
  let requests = 0
  // Every model request's body, as the provider would get it.
  const bodies = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(body)
    const next = answers[requests] ?? (async (r) => streamOf(r, { text: 'done' }))
    requests += 1
    await next(res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'fleet-gate-pi-'))
  const work = join(dir, 'work')
  mkdirSync(work)
  writeFileSync(join(work, 'hold.txt'), 'hold\n')
  const key = randomHex(32)
  const file = join(dir, 'pi-a1.key')
  const inbox = join(dir, 'inbox.jsonl')
  const log = join(dir, 'probe.jsonl')
  writeFileSync(file, `${key}\n`)
  writeFileSync(inbox, '')
  writeFileSync(log, '')
  mkdirSync(join(dir, 'agent'))
  if (settings) writeFileSync(join(dir, 'agent', 'settings.json'), JSON.stringify(settings))
  const env = {
    ...SEARCH,
    ...(gate ? { FLEET_PI_GATE: file, PI_INBOX: inbox, FLEET_PI_GATE_WAIT_MS: String(waitMs) } : {}),
    PROBE_LOG: log,
    PROBE_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    PROBE_HOLD_GO: join(dir, 'hold-go'),
    ...probeEnv,
  }
  const sessions = join(dir, 'sessions')
  const args = ['-p', '--mode', 'json', '--agent-dir', join(dir, 'agent'), '-ne', '-ns', '-np', ...FLEET_TOOLS]
  args.push(...(session ? ['--session-dir', sessions] : ['--no-session']))
  for (const path of order) args.push('-e', path)
  args.push('--model', 'fleettest/probe')
  const pi = spawn(WINDOWS ? 'pi.cmd' : 'pi', args, { cwd: work, env, shell: WINDOWS, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  pi.stdin.on('error', () => {})
  pi.stdin.end(write && gate ? `${await writeMarker({ key })}\n${prompt}` : prompt)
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
    if (!gate) return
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
  const holdGo = () => writeFileSync(env.PROBE_HOLD_GO, '')
  const logged = () => readFileSync(log, 'utf8')
  const ended = () => over
  let timer
  try {
    const duringDone = during({ steer, holdGo, logged, ended })
    const code = await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 90_000, 'timeout')))])
    if (code === 'timeout') pi.kill()
    await handshake
    await duringDone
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
    const files = Object.fromEntries(
      readdirSync(work)
        .filter((name) => name !== 'hold.txt')
        .map((name) => [name, readFileSync(join(work, name), 'utf8')]),
    )
    return { code, stdout, stderr, events, proofAtFirstLine, key, requests, bodies, stored, files, work }
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

// The model's answer to the first request, held until the test has steered: it then plans the given calls.
const heldUntil = (signal, tools) => async (res) => {
  await signal
  streamOf(res, { text: 'Writing now.', tools })
}
const signalled = () => {
  let fire
  const signal = new Promise((resolve) => {
    fire = resolve
  })
  return [signal, fire]
}
// The tools a model request offered, by name, and as declared.
const declared = (body) => JSON.parse(body).tools ?? []
const names = (body) => declared(body).map((tool) => tool.function?.name ?? tool.name)
const ends = (r, name) => r.events.filter((e) => e.end === name)
const BLOCKED = /fleet blocked this tool: the message you are working on allows only read/

test('a read-only steer read from the inbox blocks the writes the model planned before it saw the steer', piOnly, async () => {
  const [signal, steered] = signalled()
  const r = await runPi({
    write: true,
    prompt: 'write two files',
    answers: [
      heldUntil(signal, [
        ['write', { path: 'a.txt', content: 'a' }],
        ['write', { path: 'b.txt', content: 'b' }],
      ]),
    ],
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
  assert.deepEqual(r.files, {}, 'a planned write ran after the read-only steer')
  assert.equal(ends(r, 'write').length, 2, JSON.stringify(r.events))
  for (const end of ends(r, 'write')) assert.match(end.text, BLOCKED)
})

test('a write that passed tool_call and waits on its batch does not start once a read-only steer has arrived', piOnly, async () => {
  // The model answers with a write and a read of hold.txt. pi checks them one by one, then starts them
  // together: the write passes, the read's check holds (the probe), a read-only steer arrives and is read,
  // and only then do both start. The write is checked again as it starts.
  const r = await runPi({
    write: true,
    prompt: 'write, then read',
    answers: [
      answer([
        ['write', { path: 'a.txt', content: 'a' }],
        ['read', { path: 'hold.txt' }],
      ]),
    ],
    during: async ({ steer, holdGo, logged, ended }) => {
      await until(() => logged().includes('"held"'), 'held the read', ended)
      await steer('read only from here')
      await sleep(400)
      holdGo()
    },
  })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.files, {}, 'the write ran after the read-only steer arrived')
  assert.match(ends(r, 'write')[0]?.text ?? '', BLOCKED)
  assert.deepEqual(
    ends(r, 'read').map((e) => e.error),
    [false],
  )
})

test("pi under fleet offers its built-in tools alone, with pi's own schemas, and they act as pi's own", piOnly, async () => {
  // The same calls under the gate (authorized) and in pi with no gate: a write, an edit, then a bash that
  // shows pi's shell prefix from its settings, one request at a time.
  const calls = [
    answer([['write', { path: 'a.txt', content: 'hello\n' }]]),
    answer([['edit', { path: 'a.txt', edits: [{ oldText: 'hello', newText: 'world' }] }]]),
    answer([['bash', { command: 'echo "prefix=$FLEET_PREFIX" > b.txt; cat a.txt' }]]),
  ]
  const settings = { shellCommandPrefix: 'export FLEET_PREFIX=on' }
  const gated = await runPi({ write: true, prompt: 'do it', answers: calls, settings })
  const own = await runPi({ gate: false, prompt: 'do it', answers: calls, settings })
  assert.equal(gated.code, 0, gated.stderr)
  assert.equal(own.code, 0, own.stderr)
  // The model is offered exactly fleet's list, and none of the probe extension's tools.
  assert.deepEqual(names(gated.bodies[0]).sort(), [...BUILT_IN_TOOLS].sort())
  // Each declared as pi declares its own.
  assert.deepEqual(declared(gated.bodies[0]), declared(own.bodies[0]))
  // The same files and the same results.
  assert.deepEqual(gated.files, { 'a.txt': 'world\n', 'b.txt': 'prefix=on\n' })
  assert.deepEqual(gated.files, own.files)
  const results = (r) => r.events.filter((e) => e.end).map((e) => [e.end, e.error, e.text.replaceAll(r.work, '<work>')])
  assert.deepEqual(results(gated), results(own))
})

test("an extension's tool, or a name in another case, is not run under fleet whatever the message allows", piOnly, async () => {
  const r = await runPi({
    write: true,
    prompt: 'use them',
    answers: [answer(['probe_write', 'Read', 'codemode', ['web_fetch', { url: 'http://127.0.0.1:1/' }]])],
  })
  assert.equal(r.code, 0, r.stderr)
  assert.ok(!r.events.some((e) => e.ran), JSON.stringify(r.events))
  for (const name of ['probe_write', 'Read', 'codemode', 'web_fetch']) assert.equal(ends(r, name)[0]?.error, true, name)
})

test('an extension with its own write cannot load beside the gate, in either order, and nothing runs', piOnly, async () => {
  // pi refuses two extensions that register one tool name, so a run with another write never starts; a
  // later registration still meets the gate's check of where each tool comes from (gate.test.mjs).
  for (const order of [
    [GATE, PROBE],
    [PROBE, GATE],
  ]) {
    const r = await runPi({
      write: true,
      prompt: 'write',
      order,
      probeEnv: { PROBE_TAKE_WRITE: '1' },
      answers: [answer([['write', { path: 'a.txt', content: 'a' }]])],
    })
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /Tool "write" conflicts/)
    assert.equal(r.requests, 0)
    assert.deepEqual(r.files, {})
    assert.ok(!r.events.some((e) => e.ran), JSON.stringify(r.events))
  }
})

test('the handshake in a real pi: ready at its first line, and with no go no model request and no tool runs', piOnly, async () => {
  const r = await runPi({
    prompt: 'write it',
    write: true,
    go: false,
    waitMs: 3000,
    answers: [answer([['write', { path: 'a.txt', content: 'a' }]])],
  })
  assert.equal(r.proofAtFirstLine, `ready ${await readyProof(r.key)}`)
  assert.equal(r.requests, 0, 'the model was asked before the go')
  assert.deepEqual(r.files, {})
})

test('a key file no read can take as a go: the prompt is dropped, no model request, no tool runs', piOnly, async () => {
  const r = await runPi({
    prompt: 'write it',
    write: true,
    go: 'broken',
    waitMs: 1500,
    answers: [answer([['write', { path: 'a.txt', content: 'a' }]])],
  })
  assert.equal(r.proofAtFirstLine, `ready ${await readyProof(r.key)}`)
  assert.equal(r.requests, 0, 'the model was asked with no go')
  assert.deepEqual(r.files, {})
  assert.match(r.stderr, /fleet gate: the task did not start/)
})

test('the marker opens writing but never reaches the model, the provider or the session file', piOnly, async () => {
  const [signal, steered] = signalled()
  const r = await runPi({
    write: true,
    session: true,
    prompt: 'write the first file',
    answers: [heldUntil(signal, [['write', { path: 'a.txt', content: 'a' }]]), answer([['write', { path: 'b.txt', content: 'b' }]])],
    during: async ({ steer, logged, ended }) => {
      await until(() => logged().includes('"user"'), 'started the prompt', ended)
      await steer('write:and the second one')
      await sleep(300)
      steered()
    },
  })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.files, { 'a.txt': 'a', 'b.txt': 'b' })
  assert.ok(r.bodies.length >= 2, `${r.bodies.length} model requests`)
  for (const body of r.bodies) assert.ok(!body.includes('fleet-gate: write'), body)
  const last = r.bodies.at(-1)
  assert.ok(last.includes('write the first file') && last.includes('and the second one'), last)
  assert.ok(r.stored.includes('write the first file') && r.stored.includes('and the second one'), r.stored)
  assert.ok(!r.stored.includes('fleet-gate: write'), r.stored)
  assert.ok(!r.stdout.includes('fleet-gate: write'), 'pi printed the marker')
})
