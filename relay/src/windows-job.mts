// Windows only: keeps this process, and every process it starts from then on, in a job object whose
// last handle closing ends them all (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE). Windows has no process groups,
// and a process killed outright runs no handler, so a tree found by parent ids loses any process whose
// parent has already gone, a detached one included. A job holds what its members start whatever their
// parents do, and the kernel ends it.
//
// Node cannot call the Win32 job API itself, so a Windows PowerShell helper compiles a few P/Invoke
// declarations (Add-Type, .NET Framework's own compiler: nothing to install), makes the job, puts this
// process in it by its PID while this process waits on the helper's answer (so the PID is this live
// process's, never a reused one), and holds the job's only handle. The helper starts before this process
// joins the job, so it is not in it; it waits on its stdin, which only this process holds, and exits at
// its end: when this process exits or is killed, the handle closes and the kernel ends the job.
import { spawn } from 'node:child_process'

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class FleetJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic BasicLimitInformation; public Io IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok, string call) { if (!ok) { int code = Marshal.GetLastWin32Error(); throw new Exception(call + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); } }
  public static void Hold(uint pid) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    Check(job != IntPtr.Zero, "CreateJobObject");
    Extended info = new Extended();
    info.BasicLimitInformation.LimitFlags = 0x2000;
    Check(SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(Extended))), "SetInformationJobObject");
    IntPtr process = OpenProcess(0x0101, false, pid);
    Check(process != IntPtr.Zero, "OpenProcess");
    Check(AssignProcessToJobObject(job, process), "AssignProcessToJobObject");
    CloseHandle(process);
  }
}
'@
try {
  Add-Type -TypeDefinition $source
  [FleetJob]::Hold([uint32]$args[0])
} catch {
  [Console]::Out.WriteLine('error ' + ($_.Exception.Message -replace '\s+', ' '))
  exit 2
}
[Console]::Out.WriteLine('ready')
while ($null -ne [Console]::In.ReadLine()) {}
`

export type Held = { readonly held: true } | { readonly held: false; readonly why: string }

// Resolves once this process is in the job, or with why it is not. A process the helper could not put in
// the job is left as it was, and the caller says so: the job is never assumed.
export function holdInJob(timeoutMs = 30_000): Promise<Held> {
  // RELAY_POWERSHELL names another Windows PowerShell, as the relay's tests do to see a helper fail.
  const root = process.env.SystemRoot
  const powershell = process.env.RELAY_POWERSHELL || (root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : '')
  if (!powershell) return Promise.resolve({ held: false, why: 'SystemRoot is not set, so Windows PowerShell could not be found' })
  const command = `& { ${SCRIPT} } ${process.pid}`
  return new Promise<Held>((resolve) => {
    let said = ''
    let errors = ''
    let settled = false
    const settle = (held: Held) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(held)
    }
    const helper = spawn(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    const timer = setTimeout(() => {
      helper.kill()
      settle({ held: false, why: `the job helper did not answer within ${timeoutMs / 1000} seconds` })
    }, timeoutMs)
    helper.on('error', (error) => settle({ held: false, why: `the job helper could not start: ${error.message}` }))
    helper.stderr.on('data', (chunk: Buffer) => {
      errors = `${errors}${chunk}`.slice(-2000)
    })
    helper.stdout.on('data', (chunk: Buffer) => {
      said += chunk
      const line = said.split(/\r?\n/)[0] ?? ''
      if (!said.includes('\n')) return
      if (line === 'ready') settle({ held: true })
      else settle({ held: false, why: line.startsWith('error ') ? line.slice(6) : `the job helper said ${JSON.stringify(line)}` })
    })
    helper.on('exit', (code) => {
      const why = errors
        .replace(/#< CLIXML|<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      settle({ held: false, why: `the job helper exited with ${code}${why ? `: ${why.slice(0, 300)}` : ''}` })
    })
    // The helper must not keep this process alive, nor be waited on; its stdin stays open for its life.
    helper.unref()
    for (const stream of [helper.stdin, helper.stdout, helper.stderr]) (stream as unknown as { unref?: () => void }).unref?.()
  })
}
