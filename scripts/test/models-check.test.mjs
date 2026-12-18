import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, familyOf, HARNESSES, whichOf } from '../models-check.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const SCRIPT = join(root, 'scripts/models-check.mjs')
const PI_LIST = join(root, 'tests/fixtures/pi-list-models.txt')
const CODEX_LIST = join(root, 'tests/fixtures/codex-debug-models.json')
const pi = readFileSync(PI_LIST, 'utf8')
const codex = readFileSync(CODEX_LIST, 'utf8')

const FILE = {
  pi: {
    default: 'fast',
    models: {
      fast: { model: 'google/gemini-3.7-flash', thinking: 'low' },
      gone: { model: 'google/gemini-1.0-pro' },
      kimi: { model: 'bedrock-open/moonshotai.kimi-k2.5', thinking: 'high' },
    },
  },
  codex: { models: { review: { model: 'astra' }, old: { model: 'gpt-1-sol' } } },
}

test('the family rule replaces each version number with #', () => {
  assert.equal(familyOf('google/gemini-3.7-flash'), 'gemini-#-flash')
  assert.equal(familyOf('google/gemini-3.5-flash-lite'), 'gemini-#-flash-lite')
  assert.equal(familyOf('gpt-6.1-sol'), 'gpt-#-sol')
})

test('the pi fixture parses into provider/model ids with thinking support', () => {
  const listed = HARNESSES.pi.parse(pi)
  assert.ok(listed.some((m) => m.id === 'google/gemini-3.7-flash' && m.thinking))
  assert.ok(listed.some((m) => m.id === 'bedrock-open/moonshotai.kimi-k2.5' && !m.thinking))
})

test('pi: missing names, same-family models, unsupported thinking and unused providers', () => {
  const { harnesses, skipped } = check({ pi: FILE.pi }, { pi })
  assert.deepEqual(skipped, [])
  const [report] = harnesses
  assert.deepEqual(report.notListed, [{ name: 'gone', model: 'google/gemini-1.0-pro' }])
  const fast = report.sameFamily.find((s) => s.name === 'fast')
  assert.ok(fast.others.includes('google/gemini-3.8-flash'))
  assert.ok(!fast.others.includes('google/gemini-3.7-flash'))
  assert.ok(!fast.others.includes('google/gemini-3.5-flash-lite'))
  assert.deepEqual(report.thinkingUnsupported, [
    { name: 'kimi', model: 'bedrock-open/moonshotai.kimi-k2.5', thinking: 'high' },
  ])
  assert.ok(!report.unusedProviders.includes('google'))
  assert.ok(!report.unusedProviders.includes('bedrock-open'))
})

test('codex: a tier word is not reported missing; a retired id is', () => {
  const { harnesses } = check({ codex: FILE.codex }, { codex })
  const [report] = harnesses
  assert.deepEqual(report.notListed, [{ name: 'old', model: 'gpt-1-sol' }])
  assert.ok(report.sameFamily[0].others.includes('gpt-6.1-sol'))
  assert.deepEqual(report.unusedProviders, [])
})

test('an unknown harness and an empty list are skipped with a reason', () => {
  const { harnesses, skipped } = check({ other: { models: {} }, pi: FILE.pi }, { pi: '' })
  assert.deepEqual(harnesses, [])
  assert.deepEqual(
    skipped.map((s) => s.harness),
    ['other', 'pi'],
  )
})

test('a harness whose CLI is not on PATH is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  const file = join(dir, 'models.json')
  writeFileSync(file, JSON.stringify(FILE))
  const out = execFileSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8', env: { PATH: dir } })
  const { skipped } = JSON.parse(out)
  assert.deepEqual(skipped, [
    { harness: 'pi', why: 'pi is not on PATH' },
    { harness: 'codex', why: 'codex is not on PATH' },
  ])
})

test('a command is found on PATH without a shell: on Windows by its PATHEXT extension only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  writeFileSync(join(dir, 'pi'), '#!/bin/sh\n')
  writeFileSync(join(dir, 'pi.cmd'), '@echo off\r\n')
  const windows = { Path: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  // The extensionless file is a shell script Windows cannot run; pi.cmd is what runs.
  assert.equal(whichOf('pi', windows, 'win32'), join(dir, 'pi.cmd'))
  assert.equal(whichOf('codex', windows, 'win32'), undefined)
  // A quoted entry, as Windows allows for a folder with spaces, and an extension in either case.
  const spaced = join(dir, 'Program Files')
  mkdirSync(spaced)
  writeFileSync(join(spaced, 'codex.EXE'), '')
  const quoted = { Path: `C:\\nowhere;"${spaced}"`, PATHEXT: '.EXE' }
  assert.equal(whichOf('codex', quoted, 'win32')?.toLowerCase(), join(spaced, 'codex.exe').toLowerCase())
  if (process.platform !== 'win32') {
    assert.equal(whichOf('pi', { PATH: dir }, 'linux'), undefined, 'not executable yet')
    chmodSync(join(dir, 'pi'), 0o755)
    assert.equal(whichOf('pi', { PATH: dir }, 'linux'), join(dir, 'pi'))
  }
})

test("a harness CLI on PATH is run for its list, a Windows .cmd included, with no /bin/sh", () => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  const file = join(dir, 'models.json')
  writeFileSync(file, JSON.stringify({ pi: FILE.pi }))
  const env = { PATH: dir }
  if (process.platform === 'win32') {
    // It lists only when asked with the argument the check passes.
    writeFileSync(join(dir, 'pi.cmd'), `@if not "%~1"=="--list-models" exit /b 3\r\n@type "${PI_LIST}"\r\n`)
    Object.assign(env, { PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec })
  } else {
    writeFileSync(
      join(dir, 'pi'),
      `#!/bin/sh\n[ "$1" = --list-models ] || exit 3\nwhile IFS= read -r line; do printf '%s\\n' "$line"; done < '${PI_LIST}'\n`,
    )
    chmodSync(join(dir, 'pi'), 0o755)
  }
  const out = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8', env }))
  assert.deepEqual(out.skipped, [])
  assert.deepEqual(out.harnesses[0].notListed, [{ name: 'gone', model: 'google/gemini-1.0-pro' }])
})

test('the CLI exits 0 with differences and prints text with --text, leaving the file unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  const file = join(dir, 'models.json')
  const before = JSON.stringify(FILE)
  writeFileSync(file, before)
  const r = spawnSync(
    process.execPath,
    [SCRIPT, '--file', file, '--text', '--list', `pi=${PI_LIST}`, '--list', `codex=${CODEX_LIST}`],
    { encoding: 'utf8', env: { PATH: dir } },
  )
  assert.equal(r.status, 0)
  assert.match(r.stdout, /not listed: gone -> google\/gemini-1\.0-pro/)
  assert.match(r.stdout, /thinking set but not supported: kimi/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('an unreadable or invalid model file, or a bad argument, exits nonzero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  const bad = join(dir, 'bad.json')
  writeFileSync(bad, '{not json')
  for (const args of [['--file', join(dir, 'none.json')], ['--file', bad], ['--bogus']]) {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: dir } })
    assert.equal(r.status, 2, args.join(' '))
  }
})

test('the script runs when its path goes through a symlink', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'models-check-'))
  const file = join(dir, 'models.json')
  writeFileSync(file, JSON.stringify(FILE))
  try {
    symlinkSync(join(root, 'scripts'), join(dir, 'linked'))
  } catch (error) {
    // Windows makes a symlink only with Developer Mode or as an administrator.
    if (error.code === 'EPERM') return t.skip('this account may not make a symlink')
    throw error
  }
  const out = execFileSync(process.execPath, [join(dir, 'linked/models-check.mjs'), '--file', file], { encoding: 'utf8', env: { PATH: dir } })
  assert.equal(JSON.parse(out).skipped.length, 2)
})

test('the --help flag prints the usage and exits 0', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.ok(r.stdout.startsWith('usage: node scripts/models-check.mjs'))
})

