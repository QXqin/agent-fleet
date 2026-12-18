import type { EngineInterface } from 'claude-code'

// fleet's folders for one run's files (a gate key, an inbox) are made this user's alone before the first
// file goes in: on Windows by an ACL that keeps only this user, removing what the profile folder hands down
// (on a machine with Codex installed that includes its sandbox users' group); elsewhere by mode 0700.
// $.fs.write sets neither, so a command does it once per folder and process. A file in the folder takes
// the folder's ACL on Windows; elsewhere others cannot reach it through a 0700 folder.
type Engine = Pick<EngineInterface, 'env' | 'fs' | 'process' | 'session'>

const prepared = new Map<string, Promise<string | undefined>>()

// undefined when the folder is private; else why it is not.
export function privateFolder($: Engine, dir: string): Promise<string | undefined> {
  let done = prepared.get(dir)
  if (done === undefined) {
    done = makePrivate($, dir)
    prepared.set(dir, done)
    // A failure is tried again next time.
    void done.then((why) => {
      if (why !== undefined) prepared.delete(dir)
    })
  }
  return done
}

async function makePrivate($: Engine, dir: string): Promise<string | undefined> {
  // Writing a file makes the folder; the marker file is empty.
  const made = await $.fs.write(`${dir}/.private`, '').then(
    () => undefined,
    (error: unknown) => `it could not be made (${String(error)})`,
  )
  if (made) return made
  const windows =
    (
      await Promise.resolve()
        .then(() => $.session.info())
        .catch(() => undefined)
    )?.platform === 'windows'
  let argv: string[]
  if (windows) {
    const user = await $.env.get('USERNAME')
    const domain = await $.env.get('USERDOMAIN')
    if (!user) return 'USERNAME is not set'
    argv = ['icacls', dir, '/inheritance:r', '/grant:r', `${domain ? `${domain}\\` : ''}${user}:(OI)(CI)F`]
  } else argv = ['chmod', '700', dir]
  const done = await $.process
    .run(argv, { timeoutMs: 15_000 })
    .catch((error: unknown) => ({ exitCode: -1, stderr: String(error), stdout: '' }))
  if (done.exitCode !== 0)
    return `${argv[0]} exited ${done.exitCode}: ${`${done.stderr} ${done.stdout}`.replace(/\s+/g, ' ').trim().slice(0, 200)}`
  return undefined
}

// Run files a crash or a forced exit left behind: removed once older than maxAgeMs, by name pattern, best
// effort. A live run's own file is younger than that, or past the part of the run that needs it.
export async function sweep($: Pick<EngineInterface, 'fs' | 'clock'>, dir: string, pattern: RegExp, maxAgeMs: number): Promise<void> {
  const entries = await Promise.resolve()
    .then(() => $.fs.list(dir))
    .catch(() => [])
  const now = await Promise.resolve()
    .then(() => $.clock.now())
    .catch(() => Date.now())
  await Promise.all(
    entries
      .filter((entry) => entry.kind === 'file' && pattern.test(entry.name) && now - entry.mtimeMs > maxAgeMs)
      .map((entry) =>
        Promise.resolve()
          .then(() => $.fs.remove(`${dir}/${entry.name}`))
          .catch(() => undefined),
      ),
  )
}
