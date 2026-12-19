import type { AgentSpawnInput, SessionMessage } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { cachedSizes, refreshModels } from '../hooks/models'
import { helpOf } from '../hooks/prompt'
import { fixturePath } from './helpers'

type On = Parameters<TestBody>[1]

const SPAWN: AgentSpawnInput = {
  tool_use_id: 'toolu_spawn',
  subagentType: 'fleet:codex',
  prompt: 'go',
  description: 'd',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'haiku',
  background: true,
  fork: false,
}

function spawned(on: On): string[] {
  const models: string[] = []
  on('agent.spawn', (_, e) => {
    models.push(e.model ?? '')
    return { model: e.model ?? '', agentId: 'a1' }
  })
  return models
}

test("a fleet agent's model is the one its prompt asks the harness for", async ($, on) => {
  const models = spawned(on)
  await $.agent.spawn({ ...SPAWN, prompt: 'model: gpt-6-luna\n\ngo' })
  expect(models).toEqual(['gpt-6-luna'])
})

test("with no model asked a fleet agent's model names the harness, not a Claude model", async ($, on) => {
  const models = spawned(on)
  await $.agent.spawn(SPAWN)
  expect(models).toEqual(['codex'])
})

test("another plugin's spawn keeps its model", async ($, on) => {
  const models = spawned(on)
  await $.agent.spawn({ ...SPAWN, subagentType: 'other:codex', model: 'sonnet' })
  expect(models).toEqual(['sonnet'])
})

const row = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [], handle: text })
const ROWS = [
  row('user', 'u0'),
  row('assistant', 'a1'),
  row('user', 'u2'),
  row('assistant', 'a3'),
  row('user', 'u4'),
  row('assistant', 'a5'),
]

test("a fleet agent's compaction drops old rows without a summarizer, from an assistant row", async ($, on) => {
  spawned(on)
  let summarized = false
  on('session.compact', () => {
    summarized = true
    return { messages: [] }
  })
  await $.agent.spawn(SPAWN)
  const result = await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: ROWS })
  expect(summarized).toBe(false)
  expect(result.messages?.map((m) => m.handle ?? m.role)).toEqual(['user', 'a3', 'u4', 'a5'])
})

test("a fleet agent's precompute is skipped", async ($, on) => {
  spawned(on)
  await $.agent.spawn(SPAWN)
  const result = await $.session.compact({ trigger: 'precompute', agentId: 'a1', messages: ROWS })
  expect(result.skip).toBeDefined()
})

test("another agent's compaction runs as Claude Code's", async ($, on) => {
  on('agent.list', () => ({ value: [] }))
  on('session.compact', () => ({ messages: [row('user', 'summary')] }))
  const result = await $.session.compact({ trigger: 'auto', agentId: 'b1', messages: ROWS })
  expect(result.messages?.map((m) => m.text)).toEqual(['summary'])
})

test('codex lists its models in its own order, model ids only', () => {
  const debug = JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', visibility: 'list', priority: 5 },
      { slug: 'gpt-reserve', visibility: 'hide', priority: 4 },
      { slug: 'gpt-6.1-sol', visibility: 'list', priority: 1 },
    ],
  })
  expect(codex.catalogue.ids(debug)).toEqual(['gpt-6.1-sol', 'gpt-6-luna'])
  expect(codex.catalogue.ids('not json')).toEqual([])
})

test('pi lists each model id with its context and max-out sizes, as printed', () => {
  const table = `provider      model                    context  max-out  thinking  images
bedrock-open  deepseek.v3.2            164K     8K       no        no
google        gemini-3.8-flash         1.0M     65.5K    yes       yes
google        gemini-no-limits         -        65.5K    yes       yes
google        gemini-short-row
`
  expect(pi.catalogue.ids(table)).toEqual([
    'bedrock-open/deepseek.v3.2',
    'google/gemini-3.8-flash',
    'google/gemini-no-limits',
    'google/gemini-short-row',
  ])
  // A row with a cell that is not a size gives no size.
  expect(pi.catalogue.sizes?.(table)).toEqual({
    'bedrock-open/deepseek.v3.2': { context: '164K', output: '8K' },
    'google/gemini-3.8-flash': { context: '1.0M', output: '65.5K' },
  })
  expect(pi.catalogue.sizes?.('')).toEqual({})
})

test('a refresh keeps the sizes the list gave; a stored value that is not a size is dropped', async () => {
  const store = new Map<string, unknown>()
  const table = 'provider model context max-out\ngoogle gemini-3.8-flash 1.0M 65.5K\n'
  const $ = {
    store: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => void store.set(key, value) },
    env: { get: async () => '/home/u' },
    process: { run: async () => ({ exitCode: 0, stdout: table }) },
  } as unknown as Parameters<typeof refreshModels>[0]
  expect(await cachedSizes($, pi)).toEqual({})
  expect(await refreshModels($, pi)).toEqual(['google/gemini-3.8-flash'])
  expect(await cachedSizes($, pi)).toEqual({ 'google/gemini-3.8-flash': { context: '1.0M', output: '65.5K' } })
  store.set('sizes.pi', { a: { context: 'big', output: '8K' }, b: 'x', c: { context: '200K', output: '8K' } })
  expect(await cachedSizes($, pi)).toEqual({ c: { context: '200K', output: '8K' } })
  // Codex's list gives no sizes.
  expect(await refreshModels($, { ...codex, catalogue: { ...codex.catalogue, ids: () => ['gpt-6.1-sol'] } })).toEqual(['gpt-6.1-sol'])
  expect(await cachedSizes($, codex)).toEqual({})
})

const SOL = JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list', priority: 1 }] })

function codexOnPath(on: On, store: Map<string, unknown>, listing: { exitCode: number; stdout: string }) {
  const stored = new Promise<void>((resolve) => {
    on('store.set', (_, e) => {
      store.set(e.key, e.value)
      resolve()
      return { value: undefined }
    })
  })
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  mock.env(on, { PATH: '/opt/bin', HOME: '/home/u' })
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) !== '/opt/bin/codex') throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-haiku-5-5' }))
  const cwds: (string | undefined)[] = []
  on('process.run', (_, e) => {
    cwds.push(e.init?.cwd)
    return { value: { ...listing, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const described: string[] = []
  on('agent.register', (_, e) => {
    described.push(e.description)
    return { value: { agent: `fleet:${e.name}` } }
  })
  return { described, stored, cwds }
}

test("a description names the harness's first model from its last listing, and the session refreshes it", async ($, on) => {
  const store = new Map<string, unknown>([['models.codex', ['gpt-6-luna']]])
  const { described, stored, cwds } = codexOnPath(on, store, { exitCode: 0, stdout: SOL })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await stored
  // From home, so no project's own config loads.
  expect(cwds).toEqual(['/home/u'])
  expect(described[0]).toContain('`model: gpt-6-luna`')
  expect(store.get('models.codex')).toEqual(['gpt-6.1-sol'])
})

test('before any listing a description names no model, and a failed listing keeps the last one', async ($, on) => {
  const store = new Map<string, unknown>()
  const { described } = codexOnPath(on, store, { exitCode: 1, stdout: SOL })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(described[0]).not.toContain('model:')
  expect(store.has('models.codex')).toBe(false)
})

test('help lists what the harness offers', () => {
  const help = helpOf(codex, ['gpt-6.1-sol', 'gpt-6-luna'])
  expect(help).toContain('codex offers gpt-6.1-sol, gpt-6-luna.')
  expect(help).toContain('model: gpt-6.1-sol')
  expect(helpOf(codex, [])).not.toContain('offers')
})

test('the task shows the model and thinking the prompt asks for', async ($, on) => {
  const shown: string[] = []
  on('agent.spawn', (_, e) => {
    shown.push(e.description)
    return { model: e.model ?? '', agentId: 'a1' }
  })
  await $.agent.spawn({ ...SPAWN, prompt: 'model: gpt-6-luna\nthinking: high\n\ngo' })
  await $.agent.spawn({ ...SPAWN, prompt: 'go' })
  expect(shown).toEqual(['d · gpt-6-luna · high', 'd'])
})

function window(on: On, main: string, set?: string) {
  const writes: (string | undefined)[] = []
  mock.env(on, set === undefined ? {} : { CLAUDE_CODE_MAX_CONTEXT_TOKENS: set })
  on('env.set', (_, e) => {
    if (e.name === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS') writes.push(e.value)
    return { value: {} }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: main }))
  return writes
}

test("with Claude on the main loop the session sizes harness models' window past any harness context", async ($, on) => {
  const writes = window(on, 'claude-haiku-5-5')
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(writes).toEqual(['1000000000'])
})

test('a gateway model on the main loop is left alone', async ($, on) => {
  const writes = window(on, 'gpt-6.1-sol')
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(writes).toEqual([])
})

test('a window the person set is left alone', async ($, on) => {
  const writes = window(on, 'claude-haiku-5-5', '300000')
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(writes).toEqual([])
})

function switched(on: On, set: string | undefined) {
  const writes: (string | undefined)[] = []
  let value = set
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS' ? value : undefined }))
  on('env.set', (_, e) => {
    if (e.name === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS') {
      writes.push(e.value)
      value = e.value
    }
    return { value: {} }
  })
  on('classic.PostModelSwitch', () => ({}))
  return writes
}
const SWITCH = {
  from_model: 'claude-haiku-5-5',
  requested_model: null,
  source: 'command',
  context_tokens: 0,
  prompt_cache_warm: false,
  cache_ttl: '5m',
  estimated_cache_write_usd: 0,
  pricing: 'default',
} as const

test("a switch to a gateway model undoes fleet's window, and a switch back raises it again", async ($, on) => {
  const writes = switched(on, '1000000000')
  await $.classic.PostModelSwitch({ ...SWITCH, to_model: 'gpt-6.1-sol' })
  await $.classic.PostModelSwitch({ ...SWITCH, to_model: 'claude-opus-5-5' })
  expect(writes).toEqual([undefined, '1000000000'])
})

test('a switch leaves a window the person set', async ($, on) => {
  const writes = switched(on, '300000')
  await $.classic.PostModelSwitch({ ...SWITCH, to_model: 'gpt-6.1-sol' })
  expect(writes).toEqual([])
})
