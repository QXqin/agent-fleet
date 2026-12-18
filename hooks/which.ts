// Where a command name is looked for on PATH, without a shell, in order: shared by the agent types' check
// at session start (register.ts) and the model file check (scripts/models-check.mjs), so both find the
// same CLI. Plain TypeScript with no imports: node runs it as is for the script.
//
// Windows runs no file without an extension, so there only each PATHEXT extension is tried, its lower-case
// spelling first, as files are named; a PATH entry may be quoted ("C:\Program Files\x"), and the quotes are
// not part of the folder. Elsewhere the name is tried as it is, and the caller checks that it may run.
export function pathCandidates(command: string, path: string, pathext: string | undefined, windows: boolean): string[] {
  const dirs = path
    .split(windows ? ';' : ':')
    .map((dir) => (windows ? dir.replace(/^"(.*)"$/, '$1') : dir))
    .filter(Boolean)
  const listed = windows ? (pathext || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : []
  const exts = windows ? [...new Set(listed.flatMap((ext) => [ext.toLowerCase(), ext]))] : ['']
  // A folder written with backslashes is joined with one; any other with a slash, which Windows takes too.
  return dirs.flatMap((dir) => {
    const sep = windows && dir.includes('\\') ? '\\' : '/'
    return exts.map((ext) => `${dir.replace(/[\\/]+$/, '')}${sep}${command}${ext}`)
  })
}
