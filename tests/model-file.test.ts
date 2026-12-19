import type { AgentSpawnInput } from 'claude-code'
import { expect, mock, type TestBody, test } from 'claude-code/testing'
import type { Adapter } from '../hooks/adapter'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { MODEL_FILE, type NamedModels, parseModelFile } from '../hooks/model-file'
import { descriptionOf, helpOf, modelOf } from '../hooks/prompt'
import { arrange, fixturePath, lines, onRead, run, type Spawn, STEP, split } from './helpers'

type On = Parameters<TestBody>[1]

const ADAPTERS = new Map<string, Pick<Adapter, 'name' | 'thinking'>>([
  ['codex', codex],
  ['pi', pi],
])
const LISTED = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']
const FILE = {
  pi: {
    default: 'fast',
    models: {
      fast: { model: 'google/gemini-2.5-flash', thinking: 'low', about: 'quick lookups and easy edits' },
      deep: { model: 'google/gemini-2.5-pro', thinking: 'high' },
    },
  },
  codex: { models: { review: { model: 'astra', thinking: 'high' }, sol: { model: 'gpt-6-luna' } } },
}
// Rows as pi --list-models prints them.
const PI_TABLE = `provider      model                                    context  max-out  thinking  images
bedrock-open  deepseek.v3.2                            164K     8K       no        no
bedrock-open  us.moonshotai.kimi-k3.1                  1M       16.4K    yes       no
google        gemini-3.8-flash                         1.0M     65.5K    yes       yes
`
const PI: NamedModels = FILE.pi
const CODEX: NamedModels = FILE.codex

test('a valid model file gives each harness its names and default, and skips nothing', () => {
  const { named, skipped } = parseModelFile(JSON.stringify(FILE), ADAPTERS)
  expect(skipped).toEqual([])
  expect(named.get('pi')).toEqual(PI)
  expect(named.get('codex')).toEqual(CODEX)
})

test('each invalid part is skipped with one line, and the valid parts are kept', () => {
  const file = {
    gemini: { models: {} },
    codex: 'astra',
    pi: {
      default: 'nowhere',
      models: {
        'bad name': { model: 'google/gemini-2.5-flash' },
        nomodel: { thinking: 'low' },
        flag: { model: '--help' },
        loud: { model: 'google/gemini-2.5-flash', thinking: 'ultra' },
        odd: { model: 'google/gemini-2.5-flash', about: 3 },
        fast: { model: 'google/gemini-2.5-flash' },
      },
    },
  }
  const { named, skipped } = parseModelFile(JSON.stringify(file), ADAPTERS)
  expect(named.get('pi')).toEqual({ models: { fast: { model: 'google/gemini-2.5-flash' } } })
  expect(named.has('codex')).toBe(false)
  expect(named.has('gemini')).toBe(false)
  expect(skipped).toEqual([
    `fleet skipped "gemini": fleet has no harness of that name in ~/${MODEL_FILE}.`,
    `fleet skipped "codex": it has no "models" object in ~/${MODEL_FILE}.`,
    `fleet skipped pi model "bad name": a name has only letters, digits, _, - and . in ~/${MODEL_FILE}.`,
    `fleet skipped pi model "nomodel": it has no valid "model" in ~/${MODEL_FILE}.`,
    `fleet skipped pi model "flag": it has no valid "model" in ~/${MODEL_FILE}.`,
    `fleet skipped pi model "loud": "thinking" must be one of off, minimal, low, medium, high, xhigh, max in ~/${MODEL_FILE}.`,
    `fleet skipped pi model "odd": "about" must be text in ~/${MODEL_FILE}.`,
    `fleet skipped the pi "default": it names no entry of its "models" in ~/${MODEL_FILE}.`,
  ])
})

test('a file that is not JSON, or not an object, is skipped whole', () => {
  expect(parseModelFile('{ pi: ', ADAPTERS)).toEqual({
    named: new Map(),
    skipped: [`fleet skipped the whole file: it is not valid JSON in ~/${MODEL_FILE}.`],
  })
  expect(parseModelFile('[]', ADAPTERS).skipped).toEqual([`fleet skipped the whole file: it is not a JSON object in ~/${MODEL_FILE}.`])
})

test('a name sets the model and thinking level; a file name beats a tier word; a tier resolves inside it', () => {
  expect(modelOf(pi, 'deep', [], PI)).toEqual({ model: 'google/gemini-2.5-pro', thinking: 'high' })
  expect(modelOf(codex, 'review', LISTED, CODEX)).toEqual({ model: 'gpt-6-astra', thinking: 'high' })
  expect(modelOf(codex, 'sol', LISTED, CODEX)).toEqual({ model: 'gpt-6-luna' })
  expect(modelOf(codex, 'sol', LISTED)).toEqual({ model: 'gpt-6.1-sol' })
  expect(modelOf(pi, 'google/other', [], PI)).toEqual({ model: 'google/other' })
})

test('the description and help list the names, with what each is for or its model, and the default', () => {
  const description = descriptionOf(pi, [], PI)
  expect(description).toContain(
    'Named models from the model file: fast (quick lookups and easy edits), deep (google/gemini-2.5-pro). No model line: fast.',
  )
  const help = helpOf(pi, [], PI)
  expect(help).toContain('model: <name>')
  expect(help).toContain('fast (quick lookups and easy edits), deep (google/gemini-2.5-pro)')
  expect(help).toContain("Model precedence: a model line, then the model file's default, fast, then pi's own default.")
  expect(descriptionOf(pi, [])).not.toContain('Named models')
})

test("a name whose model the harness's list lacks is left out of the description, and its default with it", () => {
  // pi lists google's models, but not gemini-2.5-flash any more.
  const description = descriptionOf(pi, ['google/gemini-2.5-pro', 'google/gemini-3-flash'], PI)
  expect(description).toContain('Named models from the model file: deep (google/gemini-2.5-pro).')
  expect(description).not.toContain('fast')
  // An empty list proves nothing, and a provider pi does not list is unreachable, not retired: every name stays.
  expect(descriptionOf(pi, [], PI)).toContain('fast (quick lookups and easy edits), deep')
  expect(descriptionOf(pi, ['openai/gpt-x'], PI)).toContain('fast (quick lookups and easy edits), deep')
  // A tier word is never retired.
  expect(descriptionOf(codex, LISTED, CODEX)).toContain('review (astra), sol (gpt-6-luna)')
  expect(descriptionOf(codex, ['gpt-6.1-sol', 'gpt-6-astra'], CODEX)).toContain('Named models from the model file: review (astra).')
})

test("a name whose model the harness's list has shows that model's context and output sizes", () => {
  const sizes = pi.catalogue.sizes?.(PI_TABLE) ?? {}
  const named: NamedModels = {
    models: {
      kimi: { model: 'bedrock-open/us.moonshotai.kimi-k3.1', about: 'the first choice on Bedrock' },
      fast: { model: 'google/gemini-3.8-flash' },
      // pi runs a part of a listed id as that model, but the list has no row of this name: no size.
      part: { model: 'google/gemini-3.8-fla', about: 'a part of an id' },
      // No credential for this provider, so pi does not list it.
      opus: { model: 'anthropic/claude-opus-5-5', about: 'complex coding' },
    },
  }
  expect(descriptionOf(pi, pi.catalogue.ids(PI_TABLE), named, sizes)).toContain(
    'Named models from the model file: kimi (1M context, 16K output; the first choice on Bedrock), fast (1M context, 65K output; google/gemini-3.8-flash), part (a part of an id), opus (complex coding).',
  )
  // No sizes read yet, or an empty list: no size.
  expect(descriptionOf(pi, [], named)).toContain('kimi (the first choice on Bedrock), fast (google/gemini-3.8-flash)')
  expect(descriptionOf(pi, [], named, {})).toContain('kimi (the first choice on Bedrock), fast (google/gemini-3.8-flash)')
  // Sizes round down: a whole number from 10 up, one decimal below.
  const odd = {
    'google/gemini-3.8-flash': { context: '1.5M', output: '8.25K' },
    'bedrock-open/us.moonshotai.kimi-k3.1': { context: '262.1K', output: '9' },
  }
  expect(descriptionOf(pi, [], named, odd)).toContain(
    'kimi (262K context, 9 output; the first choice on Bedrock), fast (1.5M context, 8.2K output;',
  )
})

test('a Codex name and a tier word show no size: its list gives none', () => {
  expect('sizes' in codex.catalogue).toBe(false)
  const description = descriptionOf(codex, LISTED, CODEX)
  expect(description).toContain('review (astra), sol (gpt-6-luna)')
  expect(description).not.toContain(' context, ')
})

test('a pi id that is part of a listed id, which pi resolves to that model, is not retired', () => {
  const partial: NamedModels = { models: { quick: { model: 'google/gemini-2.5-fla' }, gone: { model: 'google/gemini-1.0-pro' } } }
  const listed = ['google/gemini-2.5-flash', 'google/gemini-3-pro']
  expect(descriptionOf(pi, listed, partial)).toContain('Named models from the model file: quick (google/gemini-2.5-fla).')
  // A Codex id is matched whole: gpt-6 is not gpt-6-sol.
  expect(descriptionOf(codex, ['gpt-6-sol'], { models: { old: { model: 'gpt-6' } } })).not.toContain('Named models')
})

test('a run naming a name whose model the harness no longer lists goes through to the harness', () => {
  expect(modelOf(pi, 'fast', ['google/gemini-2.5-pro'], PI)).toEqual({ model: 'google/gemini-2.5-flash', thinking: 'low' })
})

// The model file as session start reads it, from the test HOME.
async function withFile($: Parameters<TestBody>[0], on: On, file: unknown, logged: string[] = []) {
  onRead(on, (path) => (path === `/home/u/${MODEL_FILE}` ? { value: JSON.stringify(file) } : undefined))
  on('ui.log', (_, e) => {
    logged.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-haiku-5-5' }))
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
}

const listed = (on: On) => on('store.get', { key: 'models.codex' }, () => ({ value: LISTED }))

test("a named combination sets the run's model and thinking level", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  listed(on)
  await withFile($, on, FILE)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: review\ngo' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-astra')
  expect(JSON.parse(spawns[0]?.env?.RELAY_CONFIG ?? '{}')).toEqual({ reasoning_effort: 'high' })
  expect(store.record('a1')?.choice).toEqual({ model: 'gpt-6-astra', thinking: 'high' })
})

test("a prompt's own thinking line wins over the combination's", async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  listed(on)
  await withFile($, on, FILE)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: review\nthinking: low\ngo' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-astra')
  expect(JSON.parse(spawns[0]?.env?.RELAY_CONFIG ?? '{}')).toEqual({ reasoning_effort: 'low' })
})

test('a file name beats a tier word on a model line', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  listed(on)
  await withFile($, on, FILE)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: sol\ngo' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-luna')
})

test("the file's default beats the tier default on a first message with no model line", async ($, on) => {
  const spawns: Spawn[] = []
  const logged: string[] = []
  arrange(on, spawns, split(lines))
  listed(on)
  await withFile($, on, { codex: { default: 'review', models: FILE.codex.models } }, logged)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-astra')
  expect(logged.filter((line) => line.includes('fleet skipped'))).toEqual([])
})

test('a codex default naming a literal model id runs that model, not the newest sol, and its follow-up keeps it', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  on('store.get', { key: 'models.codex' }, () => ({ value: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra'] }))
  await withFile($, on, { codex: { default: 'main', models: { main: { model: 'gpt-6.3-astra', thinking: 'high' } } } })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6.3-astra')
  expect(JSON.parse(spawns[0]?.env?.RELAY_CONFIG ?? '{}')).toEqual({ reasoning_effort: 'high' })
  expect(store.record('a1')?.choice).toEqual({ model: 'gpt-6.3-astra', thinking: 'high' })
  // The follow-up resumes the session the first run issued, on the same model, with no model line.
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'and the tests' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  expect(spawns[1]?.env).toMatchObject({ RELAY_MODEL: 'gpt-6.3-astra', RELAY_SESSION: 'codex-s1' })
  expect(descriptionOf(codex, ['gpt-6.3-astra'], { default: 'main', models: { main: { model: 'gpt-6.3-astra' } } })).toContain(
    'No model line: main.',
  )
})

test('a missing model file changes nothing and logs nothing', async ($, on) => {
  const spawns: Spawn[] = []
  const logged: string[] = []
  arrange(on, spawns, split(lines))
  listed(on)
  onRead(on, () => {
    throw new Error('ENOENT')
  })
  on('ui.log', (_, e) => {
    logged.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-haiku-5-5' }))
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6.1-sol')
  expect(logged.filter((line) => line.includes('fleet skipped'))).toEqual([])
})

test('a skipped part is logged once at session start', async ($, on) => {
  const logged: string[] = []
  arrange(on, [], split(lines))
  await withFile($, on, { gemini: { models: {} } }, logged)
  expect(logged.filter((line) => line.includes('fleet skipped'))).toEqual([
    `fleet skipped "gemini": fleet has no harness of that name in ~/${MODEL_FILE}.`,
  ])
})

// codex on PATH, with a model file the test can change mid-session.
function liveFile(on: On, holder: { file: unknown }) {
  const described: string[] = []
  const shown: string[] = []
  mock.env(on, { PATH: '/opt/bin', HOME: '/home/u' })
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) !== '/opt/bin/codex') throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', (_, e, next) => (fixturePath(e.path) === `/home/u/${MODEL_FILE}` ? { value: JSON.stringify(holder.file) } : next(e)))
  on('store.get', (_, e) => ({ value: e.key === 'models.codex' ? LISTED : undefined }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-haiku-5-5' }))
  on('agent.register', (_, e) => {
    described.push(e.description)
    return { value: { agent: `fleet:${e.name}` } }
  })
  on('agent.spawn', (_, e) => {
    shown.push(e.description)
    return { model: e.model ?? '', agentId: 'a1' }
  })
  return { described, shown }
}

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

test('a name added to the model file mid-session works at the next agent start and renews the description', async ($, on) => {
  const holder: { file: unknown } = { file: FILE }
  const { described, shown } = liveFile(on, holder)
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  holder.file = { codex: { models: { ...FILE.codex.models, quick: { model: 'gpt-6-luna', thinking: 'low' } } } }
  await $.agent.spawn({ ...SPAWN, prompt: 'model: quick\n\ngo' })
  expect(shown).toEqual(['d · gpt-6-luna · low'])
  expect(described).toHaveLength(2)
  expect(described[1]).toContain('quick')
})

test('an unchanged model file registers nothing again at an agent start', async ($, on) => {
  const { described } = liveFile(on, { file: FILE })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await $.agent.spawn({ ...SPAWN, prompt: 'go' })
  expect(described).toHaveLength(1)
})

test('a codex model file entry with provider/id runs that provider, and is never reported as retired', async ($, on) => {
  const file = { codex: { models: { api: { model: 'daybreak/gpt-5.5', thinking: 'low' } } } }
  // Codex lists only its default provider's ids, so a provider/id is unreachable from the list, not retired.
  expect(descriptionOf(codex, LISTED, file.codex)).toContain('api (daybreak/gpt-5.5)')
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  listed(on)
  await withFile($, on, file)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: api\ngo' })
  await run($)
  expect(JSON.parse(spawns[0]?.env?.CODEX_CONFIG ?? '{}')).toEqual({ model_provider: 'daybreak', model: 'gpt-5.5' })
  expect(JSON.parse(spawns[0]?.env?.RELAY_CONFIG ?? '{}')).toEqual({ reasoning_effort: 'low' })
})

test("pi gets the run's resolved model in FLEET_AGENT_MODEL, from a model-file name or a full id, on every turn", async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines)).seed('a1', { harness: 'pi' })
  await withFile($, on, FILE)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: deep\ngo' })
  await run($)
  await $.turn.start({ turnId: 't2', agentId: 'a1', text: 'again' })
  await run($, { ...STEP, turnId: 't2', messageCount: 2 })
  await $.turn.start({ turnId: 't3', agentId: 'a1', text: 'model: bedrock-open/us.moonshotai.kimi-k3.1\nmore' })
  await run($, { ...STEP, turnId: 't3', messageCount: 3 })
  expect(spawns.map((s) => s.env?.FLEET_AGENT_MODEL)).toEqual([
    'google/gemini-2.5-pro',
    'google/gemini-2.5-pro',
    'bedrock-open/us.moonshotai.kimi-k3.1',
  ])
})
