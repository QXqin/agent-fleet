import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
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

const said = (input, cwd = process.cwd()) => {
  const run = spawnSync('node', [relay, '--', 'node', agent], {
    input,
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, FAKE_ECHO: '1' },
  })
  const text = run.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((e) => e.update?.sessionUpdate === 'agent_message_chunk')?.update.content.text
  return JSON.parse(text)
}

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

test("with the deny policy, as in bypass mode, an agent's real permission request is refused by the relay and never asked", () => {
  const { run, events, text } = relayRun({ FAKE_ASK: '1', RELAY_POLICY: 'deny', RELAY_INBOX: '' })
  assert.equal(run.status, 0)
  assert.deepEqual(JSON.parse(text), { outcome: 'selected', optionId: 'no' })
  assert.ok(events.some((e) => e.relay === 'denied' && e.command === 'printf x > /outside/f'))
  assert.ok(!events.some((e) => e.relay === 'ask'))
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
  let starter
  let relayPid
  if (via) {
    const relayPidFile = join(dir, 'relay')
    const script = `const r = require('node:child_process').spawn(process.execPath, ${JSON.stringify([relay, '--', process.execPath, agent])}, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); r.stdout.resume(); r.stdin.end('hi'); require('node:fs').writeFileSync(${JSON.stringify(relayPidFile)}, String(r.pid)); setInterval(() => {}, 1000)`
    starter = spawn(process.execPath, ['-e', script], { env, stdio: 'ignore', windowsHide: true })
    assert.ok(await until(() => existsSync(relayPidFile) && readFileSync(relayPidFile, 'utf8') !== ''), 'the relay did not start')
    relayPid = Number(readFileSync(relayPidFile, 'utf8'))
  } else {
    starter = spawn(process.execPath, [relay, '--', process.execPath, agent], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    starter.stdout.resume()
    starter.stderr.resume()
    starter.stdin.end('hi')
    relayPid = starter.pid
  }
  assert.ok(
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').includes(' '), 30_000),
    'the fake agent did not start its child',
  )
  const [agentPid, childPid] = readFileSync(pids, 'utf8').split(' ').map(Number)
  return { starter, relayPid, agentPid, childPid }
}
const leftOf = (...pids) => `left running: ${pids.filter(alive).join(', ')}`

const windowsOnly = { skip: process.platform === 'win32' ? false : 'Windows only: elsewhere the relay leads a process group' }

test('on Windows, a relay killed outright takes the agent and its detached child with it', windowsOnly, async () => {
  const { relayPid, agentPid, childPid } = await hungRun({ detached: true })
  assert.ok(alive(agentPid) && alive(childPid))
  // As the engine stops a run on Windows: no handler of the relay's runs.
  process.kill(relayPid)
  assert.ok(await until(() => !alive(agentPid) && !alive(childPid)), leftOf(agentPid, childPid))
})

test('on Windows, an agent that exits leaving a detached child of its own ends the run, and the child with it', windowsOnly, async () => {
  const { starter, relayPid, agentPid, childPid } = await hungRun({ detached: true, exit: true })
  assert.ok(await until(() => !alive(relayPid)), leftOf(relayPid))
  assert.ok(await until(() => !alive(agentPid) && !alive(childPid)), leftOf(agentPid, childPid))
  starter.kill()
})

test('on Windows, a relay whose starter is killed ends, and so do the agent and its detached child', windowsOnly, async () => {
  const { starter, relayPid, agentPid, childPid } = await hungRun({ via: true, detached: true })
  assert.ok(alive(relayPid) && alive(agentPid) && alive(childPid))
  // As when Claude Code itself is killed and nothing else ends the relay.
  starter.kill()
  assert.ok(await until(() => !alive(relayPid) && !alive(agentPid) && !alive(childPid)), leftOf(relayPid, agentPid, childPid))
})

test('on Windows, a relay that cannot make its job says so in a notice, and still runs', windowsOnly, () => {
  const env = { ...process.env, FAKE_ECHO: '1', RELAY_POWERSHELL: join(tmpdir(), 'no-such-powershell.exe') }
  const run = spawnSync(process.execPath, [relay, '--', process.execPath, agent], { input: 'hi', encoding: 'utf8', timeout: 30_000, env })
  const events = run.stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
  const notice = events.find((e) => e.relay === 'notice')
  assert.match(notice?.message ?? '', /could not hold this run in a Windows job object \(the job helper could not start: spawn .*ENOENT/)
  assert.ok(events.some((e) => e.relay === 'done'))
})
