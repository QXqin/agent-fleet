// The job helper's own answers, on Windows: the relay's tests cover the job's effect on a run.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { holdInJob, systemPowerShell } from '../src/windows-job.mts'

const windowsOnly = { skip: process.platform === 'win32' ? false : 'Windows only' }

test('Windows PowerShell is looked for under the system folder alone', () => {
  assert.equal(systemPowerShell({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(systemPowerShell({ windir: 'D:\\Win' }), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(systemPowerShell({}), undefined)
})

test('a helper that cannot start is reported, not assumed', windowsOnly, async () => {
  const held = await holdInJob({ powershell: join(tmpdir(), 'no-such-powershell.exe') })
  assert.equal(held.held, false)
  assert.match(held.why, /could not start/)
})

test('a helper that has not opened its parent in time is stopped, and the process goes on outside a job', windowsOnly, async () => {
  const held = await holdInJob({ openTimeoutMs: 1 })
  assert.deepEqual(held, { held: false, why: 'the job helper did not answer within 0.001 seconds' })
})
