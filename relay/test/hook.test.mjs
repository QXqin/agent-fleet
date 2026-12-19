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

test('a scoped structured edit is denied by the relay and named in the hook answer without a dialog', async () => {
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
        assert.equal(env.RELAY_POLICY, 'deny')
        assert.equal(env.RELAY_ADD_DIRS, '["/work/extra"]')
        const child = spawnSync(argv[0], argv.slice(1), {
          env: { ...process.env, ...env, FAKE_ASK: '1', FAKE_EDIT: '1', FAKE_ROOTS: '1' },
          input,
          encoding: 'utf8',
          timeout: 30000,
        })
        assert.equal(child.status, 0, child.stderr)
        assert.doesNotMatch(child.stdout, /"relay":"ask"/)
        assert.match(child.stdout, /"relay":"denied"/)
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
    mode: 'default',
    choice: { folder: '/work/wt' },
    writable: ['/work/extra'],
    prompt: 'edit',
    inbox,
    installed,
    signal: new AbortController().signal,
    save: async () => {},
  })
  let step = await turn.next()
  while (!step.done) step = await turn.next()
  assert.deepEqual(dialogs, [])
  assert.match(step.value.signed, /"optionId":"no"/)
  assert.match(step.value.signed, /fleet denied the request without a dialog/)
  assert.match(step.value.signed, /codex was denied permission to:\n- edit Edit files/)
})
