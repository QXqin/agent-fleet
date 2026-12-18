// Windows only: keeps this process, and every process it starts from then on, in a job object whose
// last handle closing ends them all (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE). Windows has no process groups,
// and a process killed outright runs no handler, so a tree found by parent ids loses any process whose
// parent has already gone, a detached one included. A job holds what its members start whatever their
// parents do, and the kernel ends it.
//
// Node cannot call the Win32 job API itself, so a Windows PowerShell helper compiles a few P/Invoke
// declarations (Add-Type, .NET Framework's own compiler: nothing to install) and holds the job's only
// handle. It starts before this process joins the job, so it is not in it; it waits on its stdin, which
// only this process holds, and exits at its end: when this process exits or is killed, the handle closes
// and the kernel ends the job.
//
// The steps, each answered on the helper's stdout:
//   1. `opened`: the helper holds a handle to its parent process, checked to be this one: its parent's
//      id is the one this process gave, the parent was created before the helper, and is still running.
//      A handle keeps a process's id from being reused, so from here the helper cannot reach another.
//   2. this process says `join` (only if it has not given up waiting); the helper makes the job, puts
//      the held parent in it, and says `ready`, or `error <why>` before or after.
// Giving up is safe only before `join`: after it, the helper may already hold this process in the job,
// and stopping the helper would end this process. So the wait for `ready` has no time limit.
import { spawn } from 'node:child_process'

const SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
function Say([string]$line) { Write-Output $line }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class FleetJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic BasicLimitInformation; public Io IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct BasicInfo { public IntPtr ExitStatus; public IntPtr PebBaseAddress; public IntPtr AffinityMask; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, ref BasicInfo info, int length, out int returned);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static IntPtr parent;
  static void Check(bool ok, string call) { if (!ok) { int code = Marshal.GetLastWin32Error(); throw new Exception(call + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); } }
  static long Created(IntPtr process) { long created, exited, kernel, user; Check(GetProcessTimes(process, out created, out exited, out kernel, out user), "GetProcessTimes"); return created; }
  // Holds the parent, once it is proven to be the process that gave this id.
  public static void Open(uint pid) {
    BasicInfo self = new BasicInfo(); int returned;
    int status = NtQueryInformationProcess(GetCurrentProcess(), 0, ref self, Marshal.SizeOf(typeof(BasicInfo)), out returned);
    if (status != 0) throw new Exception("NtQueryInformationProcess failed: " + status);
    if ((long)self.InheritedFromUniqueProcessId != pid) throw new Exception("the helper's parent is not the relay");
    parent = OpenProcess(0x1101, false, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION
    Check(parent != IntPtr.Zero, "OpenProcess");
    uint code; Check(GetExitCodeProcess(parent, out code), "GetExitCodeProcess");
    if (code != 259) throw new Exception("the relay has already exited");
    if (Created(parent) > Created(GetCurrentProcess())) throw new Exception("a process created after the helper holds the relay's id");
  }
  public static void Join() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    Check(job != IntPtr.Zero, "CreateJobObject");
    Extended info = new Extended();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    Check(SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(Extended))), "SetInformationJobObject");
    Check(AssignProcessToJobObject(job, parent), "AssignProcessToJobObject");
  }
}
'@
try {
  Add-Type -TypeDefinition $source -ErrorAction Stop
  [FleetJob]::Open([uint32]$args[0])
} catch {
  Say ('error ' + ($_.Exception.Message -replace '\s+', ' ') + ' [' + $_.FullyQualifiedErrorId + '; ' + $ExecutionContext.SessionState.LanguageMode + ']')
  exit 2
}
Say 'opened'
if ([Console]::In.ReadLine() -ne 'join') { exit 0 }
try { [FleetJob]::Join() } catch { Say ('error ' + ($_.Exception.Message -replace '\s+', ' ')); exit 2 }
Say 'ready'
while ($null -ne [Console]::In.ReadLine()) {}
`

export type Held = { readonly held: true; readonly helper: number } | { readonly held: false; readonly why: string }

// Where Windows PowerShell is: under the system's own folder, from SystemRoot (or windir), as Windows sets it.
export function systemPowerShell(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.SystemRoot || env.windir
  return root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : undefined
}

// Resolves once this process is in the job, or with why it is not. A process the helper could not put in
// the job is left as it was, and the caller says so: the job is never assumed. powershell and
// openTimeoutMs are for tests; the relay passes neither.
export function holdInJob(options: { powershell?: string; openTimeoutMs?: number } = {}): Promise<Held> {
  const powershell = options.powershell ?? systemPowerShell()
  if (!powershell) return Promise.resolve({ held: false, why: 'SystemRoot is not set, so Windows PowerShell could not be found' })
  const openTimeoutMs = options.openTimeoutMs ?? 30_000
  const command = `& { ${SCRIPT} } ${process.pid}`
  return new Promise<Held>((resolve) => {
    let said = ''
    let errors = ''
    let settled = false
    let joining = false
    const settle = (held: Held) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(held)
    }
    const helper = spawn(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    // Only before `join`: the helper is not holding this process in a job yet, so stopping it is safe.
    const timer = setTimeout(() => {
      if (joining) return
      helper.kill()
      settle({ held: false, why: `the job helper did not answer within ${openTimeoutMs / 1000} seconds` })
    }, openTimeoutMs)
    helper.on('error', (error) => settle({ held: false, why: `the job helper could not start: ${error.message}` }))
    helper.stdin.on('error', () => {})
    helper.stderr.on('data', (chunk: Buffer) => {
      errors = `${errors}${chunk}`.slice(-2000)
    })
    helper.stdout.on('data', (chunk: Buffer) => {
      said += chunk
      for (;;) {
        const end = said.indexOf('\n')
        if (end < 0) return
        const line = said.slice(0, end).trim()
        said = said.slice(end + 1)
        if (line === 'opened' && !settled && !joining) {
          joining = true
          helper.stdin.write('join\n')
        } else if (line === 'ready' && helper.pid !== undefined) settle({ held: true, helper: helper.pid })
        else if (line.startsWith('error ')) settle({ held: false, why: line.slice(6) })
        else if (line) settle({ held: false, why: `the job helper said ${JSON.stringify(line)}` })
      }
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
