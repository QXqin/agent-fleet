// Drive the hook with the shipped relay and a real ACP exchange. Only the engine and agent are stand-ins.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// Resolve the hook engine's extensionless imports as in scripts/contacts-check.mjs.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
  load(url, context, next) {
    return url.endsWith('.ts') ? next(url, { ...context, format: 'module-typescript' }) : next(url, context)
  },
})
const { run } = await import('../../hooks/run.ts')
const { codex } = await import('../../hooks/adapters/codex.ts')

async function exchange({ mode = 'default', scoped = true, mcp = false } = {}) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const installed = join(root, 'relay/test/fake-agent.mjs')
  const path = join(mkdtempSync(join(tmpdir(), 'fleet-edit-')), 'inbox.jsonl')
  writeFileSync(path, '')
  const inbox = { path, steers: [], interrupts: [], lines: [] }
  const world = { records: new Map(), rows: new Map(), activity: new Map(), channels: new Map(), inboxes: new Map([['a1', inbox]]) }
  const dialogs = []
  const engine = {
    plugin: { root, name: 'fleet' },
    clock: { after: () => ({ cancel() {} }) },
    fs: {
      stat: async (realPath) => ({ kind: 'dir', realPath }),
      remove: async () => {},
    },
    ui: { invalidate() {}, ask: async (q) => dialogs.push(q), notify: async (q) => dialogs.push(q) },
    process: {
      spawn({ argv, env, input }) {
        assert.equal(env.RELAY_POLICY, scoped || ['dontAsk', 'bypassPermissions'].includes(mode) ? 'deny' : 'ask')
        assert.equal(env.RELAY_ADD_DIRS, scoped ? '["/work/extra"]' : '[]')
        const fake = mcp
          ? { FAKE_MCP: JSON.stringify(scoped ? [{}, { input: { tool: 'other' } }, {}] : [{}]) }
          : { FAKE_ASK: '1', FAKE_EDIT: '1' }
        const child = spawnSync(argv[0], argv.slice(1), {
          env: { ...process.env, ...env, ...fake, FAKE_ROOTS: '1' },
          input,
          encoding: 'utf8',
          timeout: 30000,
        })
        assert.equal(child.status, 0, child.stderr)
        assert.doesNotMatch(child.stdout, /"relay":"ask"/)
        if (scoped) assert.match(child.stdout, /"relay":"denied"/)
        if (mcp) assert.match(child.stdout, /"relay":"approved_mcp"/)
        return {
          result: Promise.resolve({ code: child.status, signal: null }),
          async *[Symbol.asyncIterator]() {
            yield { stream: 'stdout', text: child.stdout }
          },
        }
      },
    },
  }
  const turn = run(world, codex, engine, {
    agentId: 'a1',
    mode,
    choice: scoped ? { folder: '/work/wt' } : {},
    writable: scoped ? ['/work/extra'] : [],
    allowMcp: ['local*/lookup'],
    prompt: 'edit',
    inbox,
    installed,
    signal: new AbortController().signal,
    save: async () => {},
  })
  let step = await turn.next()
  while (!step.done) step = await turn.next()
  assert.deepEqual(dialogs, [])
  return step.value.signed
}

test('a scoped structured edit is denied by the relay and named in the hook answer without a dialog', async () => {
  const answer = await exchange()
  assert.match(answer, /"optionId":"no"/)
  assert.match(answer, /fleet denied the request without a dialog/)
  assert.match(answer, /codex was denied permission to:\n- edit Edit files/)
})

for (const mode of ['default', 'dontAsk', 'bypassPermissions', 'acceptEdits', 'auto'])
  test(`${mode} approves a correlated MCP request once with no dialog and reports the actual server/tool`, async () => {
    const answer = await exchange({ mode, scoped: false, mcp: true })
    assert.match(answer, /\["allow_once"\]/)
    assert.match(answer, /fleet automatically approved these MCP calls:\n- local-2\/lookup/)
  })

test('a scoped run reports every automatic MCP approval beside the denial, without asking', async () => {
  const answer = await exchange({ mcp: true })
  assert.match(answer, /\["allow_once","cancel","allow_once"\]/)
  assert.match(answer, /codex was denied permission to:\n- run local-2\/other/)
  assert.match(answer, /fleet automatically approved these MCP calls:\n- local-2\/lookup\n- local-2\/lookup/)
})
