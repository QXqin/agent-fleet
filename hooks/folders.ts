import type { EngineInterface, Timer } from 'claude-code'
import type { Adapter } from './adapter'
import { isAbsolutePath, isDrivePath } from './prompt'

type Engine = Pick<EngineInterface, 'fs' | 'session' | 'clock'>
type ErrorAnswer = { error: string }
type Places = { folder?: string; writable: string[]; notes: string[] }

// Bounds on a complete scan, never permission to leave a subtree unchecked. The root is at depth zero.
const LIMIT = { folders: 2000, depth: 32, ms: 15000 }
const isGit = (name: string) => name.toLowerCase() === '.git'
const identity = (path: string) => (isDrivePath(path) ? path.replaceAll('\\', '/').replace(/^./, (drive) => drive.toUpperCase()) : path)

async function resolveFolder($: Engine, path: string): Promise<{ path: string } | ErrorAnswer> {
  if (isDrivePath(path) && (await $.session.info().catch(() => undefined))?.platform !== 'windows')
    return { error: 'a drive path such as C:/ is absolute only on Windows. Give a path from /.' }
  const found = await $.fs.stat(path, { resolve: true }).catch(() => undefined)
  if (!found) return { error: 'no folder is there. Create it first, or give the path of one that exists.' }
  if (found.kind !== 'dir') return { error: 'it is not a folder. Give the path of a folder.' }
  const real = found.realPath
  if (!real || !isAbsolutePath(real)) return { error: 'fleet could not resolve its real path.' }
  if ([...path.split(/[\\/]/), ...real.split(/[\\/]/)].some(isGit))
    return { error: 'it is a .git folder or inside one. Give the working folder instead.' }
  return { path: real }
}

// Directory operations have no cancellation API. After a timeout, issue no further reads.
async function scan($: Engine, root: string, expired: () => boolean): Promise<string | undefined> {
  const queue = [{ path: root, depth: 0 }]
  for (const dir of queue) {
    const entries = await $.fs.list(dir.path).catch(() => undefined)
    if (!entries || expired()) return `fleet could not finish checking ${dir.path}.`
    for (const entry of entries) {
      const path = `${dir.path}/${entry.name}`
      if (entry.isLink || entry.kind === 'other') return `fleet cannot check the link or special entry at ${path}.`
      if (isGit(entry.name)) {
        if (dir.depth) return `it holds a git repository at ${path}. Choose a folder inside that repository or one that holds none.`
        continue
      }
      if (entry.kind !== 'dir') continue
      if (dir.depth >= LIMIT.depth || queue.length > LIMIT.folders)
        return `fleet cannot check more than ${LIMIT.folders} subfolders or more than ${LIMIT.depth} levels. Name a smaller folder.`
      queue.push({ path, depth: dir.depth + 1 })
    }
  }
}

async function bounded<T>($: Engine, check: (expired: () => boolean) => Promise<T>): Promise<T | ErrorAnswer> {
  let timer: Timer | undefined
  let expired = false
  const timeout = new Promise<ErrorAnswer>((resolve) => {
    timer = $.clock.after(LIMIT.ms, () => {
      expired = true
      resolve({ error: 'fleet timed out checking folders. Name a smaller folder and try again.' })
    })
  })
  try {
    return await Promise.race([check(() => expired), timeout])
  } finally {
    timer?.cancel()
  }
}

export async function placesOf(
  $: Engine,
  adapter: Adapter,
  asked: { folder?: string; writable?: string[] },
  held: string | undefined,
  locked: boolean,
  readOnly: boolean,
): Promise<Places | ErrorAnswer> {
  const notes: string[] = []
  const lines = asked.writable ?? []
  if (lines.length && !adapter.writableFolders)
    notes.push(
      `${adapter.name} has no sandbox, so the writable lines changed nothing: with tools: write it can already write wherever your account can.`,
    )
  else if (lines.length && readOnly) notes.push('This message ran read-only, so its writable lines were ignored: it wrote nowhere.')
  const extra = adapter.writableFolders && !readOnly ? lines : []
  const wanted = asked.folder ?? held
  const places: Places = { writable: [], notes }
  if (wanted === undefined && !extra.length) return places
  return bounded($, async (expired) => {
    const roots = extra.map((path) => ({ key: 'writable', path }))
    if (wanted !== undefined) roots.unshift({ key: 'folder', path: wanted })
    for (const { key, path } of roots) {
      const bad = (why: string) => ({ error: `Invalid ${adapter.name} prompt line ${JSON.stringify(`${key}: ${path}`)}: ${why}` })
      const found = await resolveFolder($, path)
      if ('error' in found) return bad(found.error)
      if (key === 'folder' && locked && (!held || identity(found.path) !== identity(held)))
        return bad(
          `an agent's folder is set by its first message, and this agent ${held ? `works in ${held}` : "works in this session's folder"}. Start a new agent with this folder line.`,
        )
      if (expired()) return bad('the folder check timed out.')
      const issue = await scan($, found.path, expired)
      if (issue) return bad(issue)
      if (key === 'folder') places.folder = found.path
      else places.writable.push(found.path)
    }
    return places
  })
}

// Recheck canonical paths after any install, model lookup and gate setup, just before spawn.
export async function changedFolder($: Engine, folder?: string, writable: readonly string[] = []): Promise<string | undefined> {
  if (!folder && !writable.length) return undefined
  const checked = await bounded($, async (expired) => {
    for (const path of folder ? [folder, ...writable] : writable) {
      const current = await resolveFolder($, path)
      if (expired() || 'error' in current || identity(current.path) !== identity(path))
        return { error: `fleet could not confirm the same folder at ${path}. Check the path and send the task again.` }
    }
    return undefined
  })
  return checked?.error
}
