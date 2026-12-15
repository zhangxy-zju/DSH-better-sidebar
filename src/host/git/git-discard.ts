import { realpath } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { GitCommandError, literalPathspec, repoRoot, runGit, wslLaunch } from './git.ts'
import { repoRelativePath } from './git-hunks.ts'

async function relativeDiscardPath(root: string, path: string): Promise<string> {
  try {
    return repoRelativePath(root, path)
  } catch (error) {
    // Git may canonicalise a repository below a symlinked parent (notably
    // macOS /var -> /private/var). Canonicalise only the PARENT spelling; the
    // final name itself must never be followed before a destructive clean.
    if (!(error instanceof GitCommandError)
      || error.message !== 'A Git hunk requires a file path within the repository.') throw error
    const paths = process.platform === 'win32' || (wslLaunch(root) !== undefined && win32.isAbsolute(path)) ? win32 : posix
    if (!paths.isAbsolute(path)) throw error
    const canonical = paths.join(await realpath(paths.dirname(path)), paths.basename(path))
    return repoRelativePath(await realpath(root), canonical)
  }
}

/** Delete untracked files inside a user-selected file or folder. Git clean's
 *  default excludes ignored files, so only the same untracked set the panel
 *  displays is eligible. Tracked changes, the index and committed files stay. */
export async function discardUntracked(cwd: string, path: string, selected?: string): Promise<void> {
  const root = await repoRoot(cwd, selected)
  const relative = await relativeDiscardPath(root, path)
  const output = await runGit(root, [
    ...literalPathspec(relative), 'ls-files', '--others', '--exclude-standard', '-z', '--', relative,
  ])
  // Only validated repo-relative literal names are passed to clean.
  const paths = output.split('\0').filter(candidate => candidate !== '')
  if (!paths.some(candidate => candidate === relative || candidate.startsWith(`${relative}/`))) {
    throw new GitCommandError(`No untracked files remain at ${path}.`, 'git-discard-stale', 'ls-files')
  }
  await runGit(root, [...literalPathspec(relative), 'clean', '-f', '-d', '--quiet', '--', relative])
}
