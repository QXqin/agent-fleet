// The git subcommands a codex worker runs to keep its own work, which its sandbox makes ask every time.
const ALLOWED_SUBCOMMANDS = ['add', 'commit'] as const

// A word the shell passes as it is written: plain characters, or quotes holding no expansion or escape.
const WORD = /^(?:[A-Za-z0-9_./:@%+=,-]+|'[^']*'|"[^"$`\\!]*")+/
const SPACE = /^[ \t]+/

// The command's words, or undefined when any part of it could run, expand or redirect something else.
function wordsOf(command: string): string[] | undefined {
  const words: string[] = []
  let rest = command.trim()
  while (rest.length > 0) {
    const word = WORD.exec(rest)?.[0]
    if (word === undefined) return undefined
    words.push(word.replace(/'([^']*)'|"([^"]*)"/g, (_quoted, single, double) => single ?? double))
    rest = rest.slice(word.length)
    const space = SPACE.exec(rest)?.[0]
    if (space === undefined && rest.length > 0) return undefined
    rest = rest.slice(space?.length ?? 0)
  }
  return words
}

// Any request that runs git or names a .git folder, however it is wrapped (a shell such as pwsh -Command
// "git add x" included): what a run with a folder or writable line refuses without asking.
const RUNS_GIT = /(?:^|[\s;&|('"`\\/])git(?:\.exe)?(?=[\s'"`)]|$)/i
const NAMES_DOT_GIT = /(?:^|[\s'"`\\/=])\.git(?=[\\/\s'"`]|$)/i
export function touchesGit(request: { command?: string; title: string }): boolean {
  return [request.command ?? '', request.title].some((text) => RUNS_GIT.test(text) || NAMES_DOT_GIT.test(text))
}

// Exactly one `git add ...` or `git commit ...`, nothing before the subcommand, and never an amend
// (git takes any unambiguous prefix of --amend, so every word starting --am counts).
export function plainGitWrite(command: string): boolean {
  const words = wordsOf(command)
  if (words === undefined || words[0] !== 'git') return false
  const subcommand = words[1]
  if (!ALLOWED_SUBCOMMANDS.some((allowed) => allowed === subcommand)) return false
  return subcommand !== 'commit' || !words.some((word) => word.startsWith('--am'))
}
