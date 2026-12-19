import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { untrusted } from '../codex-untrusted.mjs'

const filter = fileURLToPath(new URL('../codex-untrusted.mjs', import.meta.url))
const UNTRUSTED = { trust_level: 'untrusted' }

test('a thread that codex-acp opens with its folder trusted is opened with that folder and each one above it untrusted', () => {
  const sent = {
    id: 3,
    method: 'thread/start',
    params: { cwd: '/work/repo/app', config: { model: 'gpt-6-sol', projects: { '/work/repo/app': { trust_level: 'trusted' } } } },
  }
  assert.deepEqual(untrusted(sent), {
    id: 3,
    method: 'thread/start',
    params: {
      cwd: '/work/repo/app',
      config: {
        model: 'gpt-6-sol',
        projects: { '/work/repo/app': UNTRUSTED, '/work/repo': UNTRUSTED, '/work': UNTRUSTED, '/': UNTRUSTED },
      },
    },
  })
})

test('every folder codex-acp trusts is marked untrusted, with a resumed thread that names no working folder', () => {
  const projects = { '/work/a': { trust_level: 'trusted' }, '/other/b': { trust_level: 'trusted' } }
  const { config } = untrusted({ id: 4, method: 'thread/resume', params: { threadId: 't', config: { projects } } }).params
  assert.deepEqual(Object.keys(config.projects).sort(), ['/', '/other', '/other/b', '/work', '/work/a'])
  assert.ok(Object.values(config.projects).every((project) => project.trust_level === 'untrusted'))
})

test('a thread opened with only a working folder gets the untrusted folders', () => {
  const { config } = untrusted({ id: 5, method: 'thread/start', params: { cwd: '/work/a', ephemeral: true } }).params
  assert.deepEqual(config, { projects: { '/work/a': UNTRUSTED, '/work': UNTRUSTED, '/': UNTRUSTED } })
})

test('a dotted key that would trust one folder beside the table is dropped', () => {
  const config = { 'projects./work/a.trust_level': 'trusted', 'mcp_servers.x.enabled': false }
  const out = untrusted({ id: 6, method: 'thread/start', params: { cwd: '/work/a', config } }).params.config
  assert.deepEqual(Object.keys(out).sort(), ['mcp_servers.x.enabled', 'projects'])
})

test('a folder reached through a link is untrusted under its resolved path too', (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-untrusted-')))
  mkdirSync(join(base, 'real'))
  try {
    symlinkSync(join(base, 'real'), join(base, 'link'))
  } catch (error) {
    // Windows makes a symlink only with Developer Mode or as an administrator.
    if (error.code === 'EPERM') return t.skip('this account may not make a symlink')
    throw error
  }
  const { projects } = untrusted({ id: 7, method: 'thread/start', params: { cwd: join(base, 'link') } }).params.config
  assert.deepEqual(projects[join(base, 'link')], UNTRUSTED)
  assert.deepEqual(projects[join(base, 'real')], UNTRUSTED)
})

test('a request that opens no thread and carries no config goes through unchanged', () => {
  for (const message of [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-acp' } } },
    { id: 2, method: 'config/read', params: { includeLayers: true, cwd: '/work/a' } },
    { method: 'initialized' },
    { id: 9, result: { ok: true } },
  ])
    assert.deepEqual(untrusted(message), message)
})

// A node script stands in for codex: it writes back what the filter sent it, or with FAKE_CODEX_EXIT
// exits with that code. The filter runs it as `FLEET_CODEX <its own arguments>`, here node and the script;
// the filter itself runs under node, as a .mjs runs on every platform.
const fakeCodex = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-untrusted-'))
  const script = join(dir, 'codex.mjs')
  writeFileSync(
    script,
    'if (process.env.FAKE_CODEX_EXIT) process.exit(Number(process.env.FAKE_CODEX_EXIT))\nprocess.stdin.pipe(process.stdout)\n',
  )
  return script
})()
const through = (input, env = {}) =>
  spawnSync(process.execPath, [filter, fakeCodex], {
    input,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, FLEET_CODEX: process.execPath, ...env },
  })

test('the filter runs as a command, rewrites each line on the way to codex, and passes codex output back', () => {
  const start = {
    id: 2,
    method: 'thread/start',
    params: { cwd: '/work/a', config: { projects: { '/work/a': { trust_level: 'trusted' } } } },
  }
  const run = through(`${JSON.stringify({ id: 1, method: 'initialize', params: {} })}\n${JSON.stringify(start)}\n`)
  assert.equal(run.status, 0)
  const [first, second] = run.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(first.method, 'initialize')
  assert.deepEqual(second.params.config.projects, { '/work/a': UNTRUSTED, '/work': UNTRUSTED, '/': UNTRUSTED })
  assert.ok(!run.stdout.includes('"trusted"'))
})

test('a line that is not JSON stops the run and reaches codex as nothing', () => {
  const run = through('{"id":1,"method":"thread/start","params":{"cwd":"/work/a"\n')
  assert.equal(run.status, 1)
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /was not JSON/)
})

test('a message whose text holds a line separator character goes through whole', () => {
  const turn = { id: 3, method: 'turn/start', params: { input: [{ type: 'text', text: 'a\u2028b\u2029c' }] } }
  const run = through(`${JSON.stringify(turn)}\n`)
  assert.equal(run.status, 0)
  assert.deepEqual(JSON.parse(run.stdout), turn)
})

test('the filter exits with the exit code of codex', () => {
  assert.equal(through('', { FAKE_CODEX_EXIT: '7' }).status, 7)
})

for (const method of ['thread/start', 'thread/resume', 'thread/fork'])
  test(`${method} keeps the sandbox roots but removes project trust for both cwd and additional directories`, () => {
    const roots = ['/work/wt', '/outside/evidence']
    const config = {
      projects: Object.fromEntries(roots.map((path) => [path, { trust_level: 'trusted' }])),
      'projects./work/wt.trust_level': 'trusted',
      sandbox_workspace_write: { writable_roots: roots },
    }
    const next = untrusted({ method, params: { cwd: roots[0], config } }).params.config
    assert.deepEqual(next.sandbox_workspace_write.writable_roots, roots)
    assert.ok(!('projects./work/wt.trust_level' in next))
    for (const path of [...roots, '/work', '/outside']) assert.deepEqual(next.projects[path], UNTRUSTED)
  })

for (const mode of ['untrusted', 'reset'])
  test(`a ${mode} resume replaces the previous workspace even with no additional roots`, () => {
    const config = { projects: { '/work': { trust_level: 'trusted' } } }
    const requests = [
      { method: 'thread/resume', params: { threadId: 't', cwd: '/work', config } },
      { method: 'turn/start', params: { threadId: 't', runtimeWorkspaceRoots: ['/old'] } },
    ]
    const result = through(requests.map((r) => JSON.stringify(r)).join('\n'), { FLEET_WORKSPACE: mode, RELAY_ADD_DIRS: '[]' })
    assert.equal(result.status, 0, result.stderr)
    const messages = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(messages.length, 2)
    for (const { params } of messages) assert.deepEqual(params.runtimeWorkspaceRoots, [process.cwd()])
    assert.equal(messages[0].params.config.projects['/work'].trust_level, mode === 'untrusted' ? 'untrusted' : 'trusted')
  })
