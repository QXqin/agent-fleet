import { expect, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { defaultModel, descriptionOf, helpOf, MODEL_RULE, modelOf } from '../hooks/prompt'
import { arrange, lines, run, type Spawn, split } from './helpers'

type On = Parameters<TestBody>[1]

const LISTED = ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']

// The cached model list, under the key fleet stores it at.
function listed(on: On, models: string[]) {
  on('store.get', { key: 'models.codex' }, () => ({ value: models }))
}

test('a tier word names the first listed model of that tier', () => {
  expect(modelOf(codex, 'sol', LISTED)).toEqual({ model: 'gpt-6.1-sol' })
  expect(modelOf(codex, 'terra', LISTED)).toEqual({ model: 'gpt-6.1-terra' })
  expect(modelOf(codex, 'astra', LISTED)).toEqual({ model: 'gpt-6-astra' })
  expect(modelOf(codex, 'luna', LISTED)).toEqual({ model: 'gpt-6-luna' })
})

test('a full model id passes through, even an older one', () => {
  expect(modelOf(codex, 'gpt-5.6-sol', LISTED)).toEqual({ model: 'gpt-5.6-sol' })
  expect(modelOf(codex, 'gpt-9-unlisted', LISTED)).toEqual({ model: 'gpt-9-unlisted' })
})

test('a tier with no listed model is an error naming the tier and the listed models', () => {
  const missing = modelOf(codex, 'astra', ['gpt-6.1-sol', 'gpt-6-luna'])
  expect(missing).toEqual({ error: expect.stringContaining('astra') })
  expect(missing).toEqual({ error: expect.stringContaining('codex lists gpt-6.1-sol, gpt-6-luna') })
  expect(modelOf(codex, 'sol', [])).toEqual({ error: expect.stringContaining('not read codex') })
})

test('an adapter without tiers treats a tier word as a model id', () => {
  const plain = { name: 'plain' }
  expect(modelOf(plain, 'sol', LISTED)).toEqual({ model: 'sol' })
  expect(descriptionOf({ ...codex, tiers: undefined }, LISTED)).not.toContain('tier')
  expect(helpOf({ ...codex, tiers: undefined }, LISTED)).not.toContain('tier')
})

test('the description and help name each tier and what it is for', () => {
  for (const text of [descriptionOf(codex, LISTED), helpOf(codex, LISTED)]) {
    expect(text).toContain('newest listed model')
    for (const [tier, about] of Object.entries(codex.tiers.about)) expect(text).toContain(`${tier} (${about})`)
  }
})

test("a run asked for a tier runs that tier's newest listed model and keeps it for follow-ups", async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  listed(on, LISTED)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: sol\ngo' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6.1-sol')
  expect(store.record('a1')?.choice?.model).toBe('gpt-6.1-sol')
})

test('a run asked for a tier no listed model has is refused with the message, and runs nothing', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  listed(on, ['gpt-6.1-sol'])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'model: astra\ngo' })
  const { result } = await run($)
  expect(result.answer).toContain('No listed codex model belongs to the astra tier')
  expect(result.answer).toContain('codex lists gpt-6.1-sol')
  expect(spawns).toEqual([])
})

test("the task shows the tier's resolved model", async ($, on) => {
  listed(on, LISTED)
  const shown: string[] = []
  on('agent.spawn', (_, e) => {
    shown.push(`${e.description} | ${e.model}`)
    return { model: e.model ?? '', agentId: 'a1' }
  })
  await $.agent.spawn({
    tool_use_id: 'toolu_spawn',
    subagentType: 'fleet:codex',
    prompt: 'model: terra\n\ngo',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    background: true,
    fork: false,
  })
  expect(shown).toEqual(['d · gpt-6.1-terra | gpt-6.1-terra'])
})

test('a first message with no model line runs the newest listed model of the default tier', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  listed(on, LISTED)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6.1-sol')
  expect(store.record('a1')?.choice?.model).toBe('gpt-6.1-sol')
})

test('with no listed default-tier model a first message runs with no model, unrefused', async ($, on) => {
  const spawns: Spawn[] = []
  arrange(on, spawns, split(lines))
  listed(on, [])
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns).toHaveLength(1)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('')
})

test('a follow-up with no model line keeps the stored model', async ($, on) => {
  const spawns: Spawn[] = []
  const store = arrange(on, spawns, split(lines))
  store.seed('a1', { session: 'sid-old', choice: { model: 'gpt-6-sol' } })
  listed(on, LISTED)
  await $.turn.start({ turnId: 't1', agentId: 'a1', text: 'go' })
  await run($)
  expect(spawns[0]?.env?.RELAY_MODEL).toBe('gpt-6-sol')
})

test('an adapter without a default tier has no default model', () => {
  const tiers = { ...codex.tiers, default: undefined }
  expect(defaultModel({ name: 'codex', tiers }, LISTED)).toBeUndefined()
  expect(defaultModel({ name: 'plain' }, LISTED)).toBeUndefined()
  expect(defaultModel(codex, LISTED)).toBe('gpt-6.1-sol')
  expect(helpOf({ ...codex, tiers }, LISTED)).toContain("Model precedence: a model line, then codex's own default.")
  expect(helpOf(codex, LISTED)).toContain("Model precedence: a model line, then the newest listed sol model, then codex's own default.")
})

test('the task shows the default tier model when no model line is given', async ($, on) => {
  listed(on, LISTED)
  const shown: string[] = []
  on('agent.spawn', (_, e) => {
    shown.push(`${e.description} | ${e.model}`)
    return { model: e.model ?? '', agentId: 'a1' }
  })
  await $.agent.spawn({
    tool_use_id: 'toolu_spawn',
    subagentType: 'fleet:codex',
    prompt: 'go',
    description: 'd',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'haiku',
    background: true,
    fork: false,
  })
  expect(shown).toEqual(['d · gpt-6.1-sol | gpt-6.1-sol'])
})

test('a provider/id is a model id, never a tier word', () => {
  expect(modelOf(codex, 'daybreak/sol', LISTED)).toEqual({ model: 'daybreak/sol' })
})

test("each harness's description states how to pick a model by the work", () => {
  for (const adapter of [codex, pi]) {
    const description = descriptionOf(adapter, LISTED)
    expect(description).toContain(MODEL_RULE)
    expect(description).toContain('the most capable model offered for any work that needs judgement, reasoning, design or review')
    expect(description).toContain('a lesser model only for clear, fully specified mechanical work')
  }
})

test('the frontier tier is the one described for work that needs judgement', () => {
  const description = descriptionOf(codex, LISTED)
  expect(description).toContain('astra (frontier, for any work that needs judgement, reasoning, design or review)')
  for (const tier of ['luna', 'terra', 'sol'] as const) expect(codex.tiers.about[tier]).toContain('fully specified mechanical')
})
