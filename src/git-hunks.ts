import { isUtf8 } from 'node:buffer'
import { posix, win32 } from 'node:path'
import { diff as readDiff, GitCommandError, literalPathspec, repoRoot, runGit, runGitRaw, wslLaunch } from './git.ts'

// Git's full-index line contains the native blob identities for both sides.
// Current Git repositories use either SHA-1 or SHA-256 object names.
const FULL_INDEX = /^([0-9a-f]{40}|[0-9a-f]{64})\.\.([0-9a-f]{40}|[0-9a-f]{64}) (100644|100755)$/
const HUNK_HEADER = /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@([^\r\n\u2028\u2029]*)$/
const OFFSET = /^Hunk #\d+ succeeded at \d+ \(offset -?\d+ lines?\)\.$/m
const CONTEXT = 3

interface HunkPatch {
  snapshot: string
  indexOid: string
  mode: string
  lines: string[]
  hunks: number[]
}

function badRequest(message: string): GitCommandError {
  return new GitCommandError(message, 'bad-request', 'diff hunk')
}

function staleHunk(message = 'The Git hunk has changed. Refresh the diff and try again.'): GitCommandError {
  return new GitCommandError(message, 'git-hunk-stale', 'apply --cached')
}

export function repoRelativePath(root: string, path: string): string {
  if (typeof path !== 'string' || path === '' || path.includes('\0') || Buffer.from(path).toString('utf8') !== path) {
    throw badRequest('A Git hunk requires a file path.')
  }
  const wsl = wslLaunch(root)
  // A WSL status path uses Linux filename rules. An absolute path from the
  // host route uses Windows syntax and needs its UNC prefix removed.
  const windows = wsl === undefined ? process.platform === 'win32' : win32.isAbsolute(path)
  const paths = windows ? win32 : posix
  const base = windows ? root : wsl?.path ?? root
  const relative = paths.relative(base, paths.resolve(base, path))
  if (relative === '' || relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
    throw badRequest('A Git hunk requires a file path within the repository.')
  }
  return windows ? relative.replaceAll('\\', '/') : relative
}

function parseIdentity(snapshot: string): { oldOid: string; newOid: string; mode: string } | undefined {
  const match = FULL_INDEX.exec(snapshot)
  if (match === null) return undefined
  const [, oldOid, newOid, mode] = match
  if (oldOid === undefined || newOid === undefined || mode === undefined
    || oldOid.length !== newOid.length || oldOid === newOid || /^0+$/.test(oldOid) || /^0+$/.test(newOid)) return undefined
  return { oldOid, newOid, mode }
}

function parsePatch(diff: string, staged: boolean): HunkPatch | undefined {
  if (!diff.endsWith('\n')) return undefined
  const lines = diff.slice(0, -1).split('\n')
  const [file, index, before, after] = lines
  // Only a single same-mode regular-file modification has these four
  // headers followed exclusively by ordinary unified hunks.
  if (!file?.startsWith('diff --git ') || !index?.startsWith('index ')
    || !before?.startsWith('--- ') || !after?.startsWith('+++ ')) return undefined
  const snapshot = index.slice('index '.length)
  const identity = parseIdentity(snapshot)
  if (identity === undefined) return undefined
  const { oldOid, newOid, mode } = identity

  const hunks: number[] = []
  for (let line = 4; line < lines.length; line += 1) {
    const text = lines[line]!
    if (HUNK_HEADER.test(text)) {
      hunks.push(line)
    } else if (hunks.length === 0 || (!/^[ +-]/.test(text) && text !== '\\ No newline at end of file')) {
      return undefined
    }
  }
  if (hunks.length === 0) return undefined
  return { snapshot, indexOid: staged ? newOid : oldOid, mode, lines, hunks }
}

async function loadHunkDiff(root: string, path: string, staged: boolean): Promise<{ diff: string; patch?: HunkPatch }> {
  const { stdout } = await runGitRaw(root, [
    ...literalPathspec(path), '-c', 'diff.suppressBlankEmpty=false',
    'diff', '--patch', '--full-index', '--no-renames', '--no-relative', '--no-color',
    '--no-ext-diff', '--no-textconv', '--ita-invisible-in-index', '--submodule=short',
    '--src-prefix=a/', '--dst-prefix=b/', '--diff-algorithm=myers', '--indent-heuristic',
    `-U${CONTEXT}`, '--inter-hunk-context=0', ...(staged ? ['--cached'] : []), '--', path,
  ], undefined, { diffContext: CONTEXT })
  const diff = stdout.toString('utf8')
  // UTF-8 is the wire encoding. Only offer a hunk when decoding and encoding
  // preserve every patch byte, including CRLF and missing-newline markers.
  if (!isUtf8(stdout) || stdout.includes(0)) return { diff }
  return { diff, patch: parsePatch(diff, staged) }
}

async function matchesIndex(root: string, path: string, patch: HunkPatch): Promise<boolean> {
  const { stdout } = await runGitRaw(root, [...literalPathspec(path), 'ls-files', '--stage', '-v', '-z', '--', path])
  // A directory pathspec can match descendants. Demand the exact stage-0
  // path and OID, with neither assume-unchanged nor skip-worktree flags, which
  // git apply would clear when replacing the index entry.
  return stdout.equals(Buffer.from(`H ${patch.mode} ${patch.indexOid} 0\t${path}\0`))
}

/** Read the exact diff whose zero-based hunk ordinals may be sent back to Git. */
export async function readHunkDiff(
  cwd: string,
  path: string,
  staged: boolean,
  selected?: string,
): Promise<{ diff: string; hunkSnapshot?: string }> {
  const root = await repoRoot(cwd, selected)
  const relative = repoRelativePath(root, path)
  const { diff, patch } = await loadHunkDiff(root, relative, staged)
  if (patch !== undefined && await matchesIndex(root, relative, patch)) return { diff, hunkSnapshot: patch.snapshot }
  // The regular preview can use textconv or a repository's structural diff
  // settings when Git's native patch cannot support hunk actions.
  return { diff: diff === '' ? diff : await readDiff(cwd, relative, staged, selected) }
}

function isolateHunk(patch: HunkPatch, ordinal: number, staged: boolean): Buffer {
  const start = patch.hunks[ordinal]!
  const end = patch.hunks[ordinal + 1] ?? patch.lines.length
  const [, rawOldStart, oldCount = '', rawNewStart, newCount = '', section] = HUNK_HEADER.exec(patch.lines[start]!)!
  let oldStart = Number(rawOldStart)
  let newStart = Number(rawNewStart)
  // Apply places a hunk at its target coordinate after preceding hunks. In
  // isolation the preceding line delta is zero. An empty range names the
  // line before its insertion point, so it is already a zero-based offset.
  const oldBias = oldCount === ',0' ? 0 : 1
  const newBias = newCount === ',0' ? 0 : 1
  if (staged) oldStart = newStart - newBias + oldBias
  else newStart = oldStart - oldBias + newBias
  const header = `@@ -${oldStart}${oldCount} +${newStart}${newCount} @@${section}`
  return Buffer.from([...patch.lines.slice(0, 4), header, ...patch.lines.slice(start + 1, end), ''].join('\n'))
}

/** Stage an unstaged hunk, or reverse a staged hunk, in the index only. */
export async function applyDiffHunk(
  cwd: string,
  path: string,
  staged: boolean,
  hunkSnapshot: string,
  hunkIndex: number,
  selected?: string,
): Promise<void> {
  if (typeof staged !== 'boolean') throw badRequest('A Git hunk requires a staged flag.')
  if (typeof hunkSnapshot !== 'string' || parseIdentity(hunkSnapshot) === undefined) {
    throw badRequest('Invalid Git hunk snapshot.')
  }
  if (!Number.isSafeInteger(hunkIndex) || hunkIndex < 0) throw badRequest('Invalid Git hunk index.')
  const root = await repoRoot(cwd, selected)
  const relative = repoRelativePath(root, path)
  const { patch } = await loadHunkDiff(root, relative, staged)
  if (patch === undefined || patch.snapshot !== hunkSnapshot) throw staleHunk()
  if (hunkIndex >= patch.hunks.length) throw badRequest('Git hunk index is out of range.')

  const args = [
    '-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '-p1', '--whitespace=nowarn',
    ...(staged ? ['--reverse'] : []),
  ]
  const options = { input: isolateHunk(patch, hunkIndex, staged) }
  try {
    // Git has no exact-position flag. Reject offsets in the dry run and
    // recheck the index entry just before Git acquires its mutation lock.
    const { stderr } = await runGitRaw(root, [...args, '--check', '--verbose', '-'], undefined, options)
    if (OFFSET.test(stderr) || !await matchesIndex(root, relative, patch)) throw staleHunk()
    await runGit(root, [...args, '-'], undefined, options)
  } catch (error) {
    if (error instanceof GitCommandError) throw staleHunk(error.message)
    throw error
  }
}
