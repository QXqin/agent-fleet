import { expect, mock, type TestBody, test } from 'claude-code/testing'
import { codex } from '../hooks/adapters/codex'
import { pi } from '../hooks/adapters/pi'
import { MODEL_FILE } from '../hooks/model-file'
import { retiredIds } from '../hooks/model-freshness'
import { fixturePath } from './helpers'

type On = Parameters<TestBody>[1]

const CHECKED = '/home/u/.claude/agent-fleet/models-checked.json'
const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000
const FILE = { codex: { models: { old: { model: 'gpt-5-retired' }, live: { model: 'gpt-6.1-sol' }, top: { model: 'astra' } } } }
const LIST = JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list', priority: 1 }] })

test('a retired id is one the live list lacks; a tier word never is', () => {
  expect(retiredIds(codex, ['astra', 'gpt-6.1-sol', 'gpt-5-retired', 'gpt-5-retired'], ['gpt-6.1-sol'])).toEqual(['gpt-5-retired'])
  expect(retiredIds(pi, ['google/gemini-2.5-flash'], ['google/gemini-3.8-flash'])).toEqual(['google/gemini-2.5-flash'])
})

// codex on PATH with the model file above; resolves once the background check has logged or written.
function session(on: On, listing: { exitCode: number; stdout: string }, checked?: unknown) {
  const logged: string[] = []
  const writes: { path: string; text: string }[] = []
  let settle = () => {}
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  mock.env(on, { PATH: '/opt/bin', HOME: '/home/u' })
  on('fs.stat', (_, e) => {
    if (fixturePath(e.path) !== '/opt/bin/codex') throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', (_, e) => {
    if (fixturePath(e.path) === `/home/u/${MODEL_FILE}`) return { value: JSON.stringify(FILE) }
    if (fixturePath(e.path) === CHECKED && checked !== undefined) return { value: JSON.stringify(checked) }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e) => {
    writes.push({ path: fixturePath(e.path), text: e.text })
    settle()
    return { value: undefined }
  })
  const store = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('clock.now', () => ({ value: NOW }))
  on('process.run', () => {
    if (listing.exitCode !== 0) settle()
    return { value: { ...listing, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.log', (_, e) => {
    logged.push(e.text)
    if (e.text.includes('no longer lists')) settle()
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-haiku-5-5' }))
  on('agent.register', (_, e) => ({ value: { agent: `fleet:${e.name}` } }))
  return { logged, writes, settled }
}

// Lets the background check run to its end.
async function flush() {
  for (let i = 0; i < 200; i += 1) await Promise.resolve()
}

// The shape of a real pi --list-models table, with no anthropic credential in the environment.
const PI_TABLE = `provider      model                                    context  max-out  thinking  images
bedrock-open  deepseek.v3.2                            164K     8K       no        no
bedrock-open  us.moonshotai.kimi-k3.1                  256K     16K      yes       yes
google        gemini-3.8-flash                         1M       64K      yes       yes
`

test('an id whose provider pi does not list is unreachable here, not retired', () => {
  const listed = pi.catalogue.ids(PI_TABLE)
  const file = [
    'anthropic/claude-opus-5-5',
    'bedrock-open/deepseek.v3.2',
    'bedrock-open/us.moonshotai.kimi-k3.1',
    'google/gemini-3.8-flash',
    'google/gemini-2.5-flash',
  ]
  expect(retiredIds(pi, file, listed)).toEqual(['google/gemini-2.5-flash'])
})

test('session start logs a model file name whose id the live list lacks, and records the time', async ($, on) => {
  const { logged, writes, settled } = session(on, { exitCode: 0, stdout: LIST })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await settled
  await flush()
  expect(writes).toEqual([{ path: CHECKED, text: `${JSON.stringify({ codex: NOW })}\n` }])
  expect(logged.filter((l) => l.includes('no longer lists'))).toEqual([
    'fleet: codex no longer lists old (gpt-5-retired) from ~/.claude/agent-fleet/models.json. Run /fleet:models to compare and fix the file.',
  ])
})

test('a check within a day of the last one logs and writes nothing', async ($, on) => {
  const { logged, writes } = session(on, { exitCode: 0, stdout: LIST }, { codex: NOW - DAY + 1 })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await flush()
  expect(writes).toEqual([])
  expect(logged.filter((l) => l.includes('no longer lists'))).toEqual([])
})

test('a harness that cannot list its models logs and writes nothing', async ($, on) => {
  const { logged, writes, settled } = session(on, { exitCode: 1, stdout: '' })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await settled
  await flush()
  expect(writes).toEqual([])
  expect(logged.filter((l) => l.includes('no longer lists'))).toEqual([])
})

test('a codex provider/id is not retired: codex lists only its default provider', () => {
  expect(retiredIds(codex, ['daybreak/gpt-5.5', 'gpt-5-retired'], ['gpt-6.1-sol'])).toEqual(['gpt-5-retired'])
})
