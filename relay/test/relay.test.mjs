import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const relay = fileURLToPath(new URL('../relay.mjs', import.meta.url))
const agent = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))

test("an agent's error keeps the cause its data carries, not only 'Internal error'", () => {
  const run = spawnSync('node', [relay, '--', 'node', agent], { input: 'hi', encoding: 'utf8', timeout: 20_000 })
  const events = run.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const error = events.find((e) => e.relay === 'error')
  assert.equal(error?.message, "Internal error: You've hit your usage limit. Try again at 10:04 PM.")
  assert.equal(run.status, 1)
})

// The relay attaches an image only by a path from /, as Claude's screenshots are named on macOS and Linux.
const posixPaths = { skip: process.platform === 'win32' ? 'the relay attaches only paths from /, which Windows paths are not' : false }

const said = (input, cwd = process.cwd(), env = {}) => {
  const run = spawnSync('node', [relay, '--', 'node', agent], {
    input,
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, FAKE_ECHO: '1', ...env },
  })
  const text = run.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((e) => e.update?.sessionUpdate === 'agent_message_chunk')?.update.content.text
  return JSON.parse(text)
}

test("the session opens in the relay's own folder, with the writable folders it was given", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-folder-')))
  const extra = realpathSync(mkdtempSync(join(tmpdir(), 'relay-extra-')))
  assert.deepEqual(said('hi', dir, { FAKE_ROOTS: '1', RELAY_ADD_DIRS: JSON.stringify([extra]) }).opened, {
    cwd: dir,
    additionalDirectories: [extra],
  })
  // None given: none asked for, from any agent.
  assert.deepEqual(said('hi', dir).opened, { cwd: dir })
})

test('writable folders for an agent that does not take them fail the run, before any session', () => {
  const run = spawnSync('node', [relay, '--', 'node', agent], {
    input: 'hi',
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, FAKE_ECHO: '1', RELAY_ADD_DIRS: JSON.stringify([tmpdir()]) },
  })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /does not take additional folders/)
  assert.ok(!run.stdout.includes('"relay":"session"'), run.stdout)
})

test('the relay offers streamed command output, no terminal of its own, and no plan capability', () => {
  const { offered } = said('hi')
  // With one, codex-acp sends a markdown plan as plan_update, which fleet does not draw, in place of text.
  assert.equal(offered.plan, undefined)
  assert.equal(offered._meta.terminal_output_delta, true)
  assert.equal(offered.terminal, false)
})

test(
  'an image under the working folder goes along to an agent that takes images; a missing, fake or outside one stays text',
  posixPaths,
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-test-'))
    const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'))
    const png = join(dir, 'shot.png')
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(dir, 'fake.png'), 'not a png')
    writeFileSync(join(outside, 'secret.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const prompt = `Look at ${png}, ${join(dir, 'gone.png')}, ${join(dir, 'fake.png')}, ${join(outside, 'secret.png')} and docs${png}`
    assert.deepEqual(said(prompt, dir).blocks, ['text', 'image:image/png:8'])
  },
)

test('a symlink or .. that leads out of the working folder stays text, and at most four images go along', posixPaths, () => {
  // Real paths (macOS's temp folder is itself a symlink), so only the link or the .. decides.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-test-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'relay-outside-')))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  writeFileSync(join(outside, 'secret.png'), png)
  symlinkSync(join(outside, 'secret.png'), join(dir, 'link.png'))
  mkdirSync(join(dir, 'sub'))
  // Written out, not joined: join would resolve the .. before the relay sees it.
  const outOfRoots = `${dir}/sub/../../${outside.split('/').pop()}/secret.png`
  assert.deepEqual(said(`See ${join(dir, 'link.png')} and ${outOfRoots}`, dir).blocks, ['text'])
  const many = [1, 2, 3, 4, 5].map((n) => {
    const path = join(dir, `${n}.png`)
    writeFileSync(path, png)
    return path
  })
  assert.equal(said(`See ${many.join(' ')}`, dir).blocks.length, 1 + 4)
})

// The relay's own events and the agent's answer text, from a run on the fake agent.
const relayRun = (env) => {
  const run = spawnSync(process.execPath, [relay, '--', process.execPath, agent], {
    input: 'hi',
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...env },
  })
  const events = run.stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
  const text = events
    .filter((e) => e.update?.sessionUpdate === 'agent_message_chunk')
    .map((e) => e.update.content.text)
    .join('')
  return { run, events, text }
}

const inboxFile = () => {
  const file = join(mkdtempSync(join(tmpdir(), 'relay-inbox-')), 'inbox.jsonl')
  writeFileSync(file, '')
  return file
}

test("with the deny policy, as in bypass mode, an agent's real permission request is refused by the relay and never asked", () => {
  // With an inbox, as fleet runs it: the deny comes from the policy, not from having nowhere to ask.
  const { run, events, text } = relayRun({ FAKE_ASK: '1', RELAY_POLICY: 'deny', RELAY_INBOX: inboxFile() })
  assert.equal(run.status, 0)
  assert.deepEqual(JSON.parse(text), { outcome: 'selected', optionId: 'no' })
  assert.ok(events.some((e) => e.relay === 'denied' && e.command === 'printf x > /outside/f'))
  assert.ok(!events.some((e) => e.relay === 'ask'))
})

for (const [what, fake, choice, result] of [
  ['a command', { FAKE_ASK: '1' }, 'yes', { outcome: 'selected', optionId: 'yes' }],
  ['an unlisted MCP tool', { RELAY_ALLOW_MCP: '["local*/other"]', FAKE_MCP: '[{}]' }, 'cancel', ['cancel']],
  [
    'an MCP request with extra permissions',
    { RELAY_ALLOW_MCP: '["local*/lookup"]', FAKE_MCP: '[{"request":{"network":true}}]' },
    'cancel',
    ['cancel'],
  ],
])
  test(`the ask policy forwards ${what} and honors the inbox answer`, async () => {
    const inbox = inboxFile()
    const child = spawn(process.execPath, [relay, '--', process.execPath, agent], {
      env: { ...process.env, ...fake, RELAY_POLICY: 'ask', RELAY_INBOX: inbox },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    child.stdin.end('hi')
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    const events = () =>
      out
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
    assert.ok(await until(() => events().some((e) => e.relay === 'ask')), 'the relay asked nothing')
    const ask = events().find((e) => e.relay === 'ask')
    writeFileSync(inbox, `${JSON.stringify({ answer: ask.id, optionId: choice })}\n`)
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.equal(code, 0)
    const text = events()
      .filter((e) => e.update?.sessionUpdate === 'agent_message_chunk')
      .map((e) => e.update.content.text)
      .join('')
    assert.deepEqual(JSON.parse(text), result)
    assert.ok(!events().some((e) => e.relay === 'denied' || e.relay === 'approved_mcp'))
  })

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}
const until = async (done, ms = 10_000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}
// Starts the relay on a fake agent whose prompt never ends and that starts a child of its own; resolves
// with the pids once both are up. via: a node process that starts the relay with its stdout piped,
// standing in for Claude Code. detached: the agent's child is a detached process. exit: the agent exits
// once its child is up, leaving it.
async function hungRun({ via = false, detached = false, exit = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tree-'))
  const pids = join(dir, 'pids')
  const env = { ...process.env, FAKE_HANG: pids, ...(detached ? { FAKE_DETACHED: '1' } : {}), ...(exit ? { FAKE_EXIT: '1' } : {}) }
  const outFile = join(dir, 'out')
  writeFileSync(outFile, '')
  let starter
  let relayPid
  if (via) {
    const relayPidFile = join(dir, 'relay')
    const script = `const fs = require('node:fs'); const r = require('node:child_process').spawn(process.execPath, ${JSON.stringify([relay, '--', process.execPath, agent])}, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); r.stdout.on('data', (d) => fs.appendFileSync(${JSON.stringify(outFile)}, d)); r.stdin.end('hi'); fs.writeFileSync(${JSON.stringify(relayPidFile)}, String(r.pid)); setInterval(() => {}, 1000)`
    starter = spawn(process.execPath, ['-e', script], { env, stdio: 'ignore', windowsHide: true })
    assert.ok(await until(() => existsSync(relayPidFile) && readFileSync(relayPidFile, 'utf8') !== ''), 'the relay did not start')
    relayPid = Number(readFileSync(relayPidFile, 'utf8'))
  } else {
    starter = spawn(process.execPath, [relay, '--', process.execPath, agent], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    starter.stdout.on('data', (chunk) => appendFileSync(outFile, chunk))
    starter.stderr.resume()
    starter.stdin.end('hi')
    relayPid = starter.pid
  }
  assert.ok(
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').includes(' '), 30_000),
    'the fake agent did not start its child',
  )
  const [agentPid, childPid] = readFileSync(pids, 'utf8').split(' ').map(Number)
  // The relay's own events: on Windows, `job` once it is in its job object, naming the helper that holds it.
  const events = () =>
    readFileSync(outFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
  return { starter, relayPid, agentPid, childPid, events }
}
const leftOf = (...pids) => `left running: ${pids.filter(alive).join(', ')}`

const windowsOnly = { skip: process.platform === 'win32' ? false : 'Windows only: elsewhere the relay leads a process group' }

// The run went the job's way: a `job` event, and no notice that the job could not be made.
const helperOf = (events) => {
  assert.ok(!events.some((e) => e.relay === 'notice'), JSON.stringify(events.find((e) => e.relay === 'notice')))
  const job = events.find((e) => e.relay === 'job')
  assert.ok(job, 'the relay did not report its job')
  return job.helper
}

test('on Windows, a relay killed outright takes the agent, its detached child and the job helper with it', windowsOnly, async () => {
  const { relayPid, agentPid, childPid, events } = await hungRun({ detached: true })
  const helper = helperOf(events())
  assert.ok(alive(agentPid) && alive(childPid) && alive(helper))
  // As the engine stops a run on Windows: no handler of the relay's runs.
  process.kill(relayPid)
  assert.ok(await until(() => !alive(agentPid) && !alive(childPid) && !alive(helper)), leftOf(agentPid, childPid, helper))
})

test('on Windows, an agent that exits leaving a detached child of its own ends the run, and the child with it', windowsOnly, async () => {
  const { starter, relayPid, agentPid, childPid, events } = await hungRun({ detached: true, exit: true })
  const helper = helperOf(events())
  assert.ok(await until(() => !alive(relayPid)), leftOf(relayPid))
  assert.ok(await until(() => !alive(agentPid) && !alive(childPid) && !alive(helper)), leftOf(agentPid, childPid, helper))
  starter.kill()
})

test('on Windows, a relay whose starter is killed ends, and so do the agent and its detached child', windowsOnly, async () => {
  const { starter, relayPid, agentPid, childPid, events } = await hungRun({ via: true, detached: true })
  assert.ok(await until(() => events().some((e) => e.relay === 'job')), 'the relay did not report its job')
  const helper = helperOf(events())
  assert.ok(alive(relayPid) && alive(agentPid) && alive(childPid))
  // As when Claude Code itself is killed and nothing else ends the relay.
  starter.kill()
  assert.ok(
    await until(() => !alive(relayPid) && !alive(agentPid) && !alive(childPid) && !alive(helper)),
    leftOf(relayPid, agentPid, childPid, helper),
  )
})

// A relay whose job cannot be made says so in a notice and runs on: the helper's failures are in
// windows-job.test.mjs, and the notice reaching the answer, failed or not, in tests/adapters/codex.test.ts.
// No switch makes the relay itself fail to make its job: one would be a way to turn the job off.

// A process's Windows PowerShell children: the job helper, before it reports itself.
const childrenOf = (pid) =>
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='powershell.exe'").ProcessId`,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
    },
  )
    .stdout.split(/\s+/)
    .filter(Boolean)
    .map(Number)

test('on Windows, a relay killed while its job helper starts leaves no helper behind', windowsOnly, async () => {
  const child = spawn(process.execPath, [relay, '--', process.execPath, agent], {
    env: { ...process.env, FAKE_HANG: join(mkdtempSync(join(tmpdir(), 'relay-early-')), 'pids') },
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  })
  child.stdin.end('hi')
  let helpers = []
  const found = () => {
    helpers = childrenOf(child.pid)
    return helpers.length > 0
  }
  assert.ok(await until(found, 20_000), 'no helper started')
  // Before the helper has answered: PowerShell is still compiling.
  child.kill()
  assert.ok(await until(() => helpers.every((pid) => !alive(pid)), 20_000), leftOf(...helpers))
})

test('as on main, an ordinary interrupt sends literal option lines to the same ACP session', () => {
  const inbox = inboxFile()
  const interrupt = 'model: bogus\ntools: read\nbrief: /missing.md\nnext'
  writeFileSync(inbox, `${JSON.stringify({ interrupt })}\n`)
  const { run, events, text } = relayRun({ RELAY_INBOX: inbox, FAKE_INTERRUPT: `${inbox}.opened`, FAKE_ECHO: '1' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(JSON.parse(text).replacement, interrupt)
  assert.deepEqual(
    events.filter((e) => ['session', 'interrupted', 'restart', 'steered'].includes(e.relay)).map((e) => e.relay),
    ['session', 'steered', 'interrupted', 'steered'],
  )
})

for (const [name, env, message] of [
  ['an active MCP grant', { RELAY_ALLOW_MCP: '["local/lookup"]' }, { interrupt: 'next' }],
  ['a new MCP grant', {}, { interrupt: 'allow-mcp: local/lookup\nnext', restart: true }],
  ['a held folder', { FLEET_WORKSPACE: 'untrusted' }, { interrupt: 'next' }],
  ['a newly requested writable folder', {}, { interrupt: 'writable: /new\nnext', restart: true }],
])
  test(`${name} hands the interrupt back to fleet`, () => {
    const inbox = inboxFile()
    writeFileSync(inbox, `${JSON.stringify(message)}\n`)
    const { run, events } = relayRun({ ...env, RELAY_INBOX: inbox, FAKE_INTERRUPT: `${inbox}.opened` })
    assert.equal(run.status, 0, run.stderr)
    assert.ok(events.some((e) => e.relay === 'restart'))
    assert.equal(events.filter((e) => e.relay === 'steered').length, 1)
  })

test('CODEX_CONFIG passes through unchanged as on main, except for writable roots on a scoped run or reset', () => {
  const kept = {
    model: 'chosen',
    sandbox_workspace_write: { network_access: false },
    features: { plugins: false },
    mcp_servers: { local: { env: { writable_roots: 'label' } } },
  }
  const config = JSON.stringify(
    {
      ...kept,
      sandbox_workspace_write: { ...kept.sandbox_workspace_write, writable_roots: ['/old'] },
      'sandbox_workspace_write.writable_roots': ['/stale'],
    },
    null,
    2,
  )
  const received = (mode) => said('hi', process.cwd(), { FAKE_CONFIG: '1', CODEX_CONFIG: config, FLEET_WORKSPACE: mode }).config
  assert.equal(received(''), config)
  for (const mode of ['untrusted', 'reset']) assert.deepEqual(JSON.parse(received(mode)), kept)
})

test('the relay cancels without reprompting, then session/load takes only the replacement roots', () => {
  const inbox = inboxFile()
  const opened = `${inbox}.opened`
  const extra = realpathSync(mkdtempSync(join(tmpdir(), 'relay-before-')))
  const replacement = realpathSync(mkdtempSync(join(tmpdir(), 'relay-after-')))
  writeFileSync(inbox, `${JSON.stringify({ interrupt: 'next' })}\n${JSON.stringify('queued')}\n`)
  const { run, events } = relayRun({ RELAY_INBOX: inbox, RELAY_ADD_DIRS: JSON.stringify([extra]), FAKE_ROOTS: '1', FAKE_INTERRUPT: opened })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(readFileSync(opened, 'utf8')).additionalDirectories, [extra])
  assert.equal(events.filter((e) => e.relay === 'steered').length, 1)
  assert.ok(events.some((e) => e.relay === 'prompt_done' && e.stopReason === 'cancelled'))
  assert.ok(events.some((e) => e.relay === 'restart'))
  const sessionId = events.find((e) => e.relay === 'session').sessionId
  const cwd = JSON.parse(readFileSync(opened, 'utf8')).cwd
  for (const roots of [[], [replacement]]) {
    const loaded = said('next', cwd, { FAKE_ROOTS: '1', RELAY_SESSION: sessionId, RELAY_ADD_DIRS: JSON.stringify(roots) }).opened
    assert.deepEqual(loaded, { sessionId, cwd, ...(roots.length ? { additionalDirectories: roots } : {}) })
  }
})

test('a structured edit without command text receives a deny without an ask', () => {
  const { run, events, text } = relayRun({ FAKE_ASK: '1', FAKE_EDIT: '1', RELAY_POLICY: 'deny', RELAY_INBOX: inboxFile() })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(text), { outcome: 'selected', optionId: 'no' })
  assert.ok(events.some((e) => e.relay === 'denied' && e.title === 'Edit files'))
  assert.ok(!events.some((e) => e.relay === 'ask'))
})

test('only live, unambiguous MCP approvals match exact names or a server prefix, once per call', () => {
  const cases = [
    { skip: true },
    { done: true },
    { input: { server: null } },
    { input: { server: '' } },
    { input: { tool: null } },
    { input: { tool: 'lookup_more' } },
    { input: { server: 'LOCAL' } },
    { input: { server: 'unrelated' } },
    { input: { server: 'exact-2', tool: 'get' } },
    { start: { _meta: {} } },
    { start: { kind: 'edit' } },
    { start: { locations: [{ path: '/etc' }] } },
    { input: { permissions: { fileSystem: { write: ['/'] } } } },
    { request: { sessionId: 'other' } },
    { request: { _meta: {} } },
    { request: { _meta: { is_mcp_tool_approval: true, network: true } } },
    { request: { additionalPermissions: { network: { enabled: true } } } },
    {
      request: {
        options: [
          { optionId: 'allow_always', kind: 'allow_once', name: 'Always' },
          { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
        ],
      },
    },
    { call: { toolCallId: 'missing' } },
    { call: { kind: 'edit' } },
    { call: { _meta: { sandbox: 'danger-full-access' } } },
    { call: { rawInput: { permissions: { file_system: { write: ['/'] } } } } },
    { call: { rawInput: { command: 'git add .' } } },
    { call: { sandboxPermissions: 'require_escalated' } },
  ]
  const noReject = { request: { options: [{ optionId: 'allow_always', kind: 'allow_always', name: 'Always' }] } }
  const valid = [{ input: { server: 'exact', tool: 'get' } }, { input: { server: 'local' } }, { repeat: 2 }]
  const { run, events, text } = relayRun({
    RELAY_ALLOW_MCP: '["local*/lookup","exact/get"]',
    RELAY_POLICY: 'deny',
    FAKE_MCP: JSON.stringify([...cases, noReject, ...valid]),
  })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(text), [...cases.map(() => 'cancel'), 'cancelled', 'allow_once', 'allow_once', 'allow_once', 'cancel'])
  assert.deepEqual(
    events.filter((e) => e.relay === 'approved_mcp').map((e) => e.name),
    ['exact/get', 'local/lookup', 'local-2/lookup'],
  )
})
