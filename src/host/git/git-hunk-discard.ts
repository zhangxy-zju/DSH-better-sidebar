import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { GitCommandError, literalPathspec, repoRoot, runGitRaw } from './git.ts'
import { readHunkDiff, repoRelativePath } from './git-hunks.ts'

function stale(): GitCommandError {
  return new GitCommandError('The working file changed. Review the refreshed diff and try again.', 'git-hunk-stale', 'discard hunk')
}

function gitOid(bytes: Buffer, algorithm: 'sha1' | 'sha256'): string {
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/** Locate a unified diff range over the physical blob, retaining each line's
 * terminator. A zero-line range starts after the numbered line. */
function byteRange(bytes: Buffer, start: string, count = '1'): [number, number] {
  const length = Number(count)
  const first = Number(start) - (length === 0 ? 0 : 1)
  let offset = 0
  let begin = 0
  for (let line = 0; line < first + length; line += 1) {
    if (line === first) begin = offset
    if (offset >= bytes.length) throw stale()
    const newline = bytes.indexOf(10, offset)
    offset = newline === -1 ? bytes.length : newline + 1
  }
  return [length === 0 ? offset : begin, offset]
}

/** Restore only the selected range from the index. Both sides must still
 * match the displayed Git blob IDs before the working file can be replaced. */
export async function discardDiffHunk(
  cwd: string,
  path: string,
  hunkSnapshot: string,
  hunkIndex: number,
  selected?: string,
): Promise<void> {
  const identity = /^([0-9a-f]{40}|[0-9a-f]{64})\.\.([0-9a-f]{40}|[0-9a-f]{64}) (100644|100755)$/.exec(hunkSnapshot)
  if (identity === null || !Number.isSafeInteger(hunkIndex) || hunkIndex < 0) {
    throw new GitCommandError('Invalid Git hunk selection.', 'bad-request', 'discard hunk')
  }
  const [, oldOid, newOid, mode] = identity
  const root = await repoRoot(cwd, selected)
  const relative = repoRelativePath(root, path)
  const patch = await readHunkDiff(root, relative, false, root)
  if (patch.hunkSnapshot !== hunkSnapshot) throw stale()
  const header = [...patch.diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)][hunkIndex]
  if (header === undefined) throw new GitCommandError('Invalid Git hunk index.', 'bad-request', 'discard hunk')

  const absolute = join(root, relative)
  const parent = dirname(absolute)
  const canonicalRoot = await realpath(root)
  const canonicalParent = await realpath(parent)
  if (canonicalParent !== dirname(join(canonicalRoot, relative))) throw stale()
  const file = await lstat(absolute)
  if (!file.isFile()) throw stale()
  const { stdout: indexed } = await runGitRaw(root, ['cat-file', 'blob', oldOid!])
  const current = await readFile(absolute)
  const algorithm = oldOid!.length === 64 ? 'sha256' : 'sha1'
  if (gitOid(indexed, algorithm) !== oldOid || gitOid(current, algorithm) !== newOid) {
    throw new GitCommandError('Git applies content conversion to this file. Use the file-level discard action.', 'git-error', 'discard hunk')
  }
  const [oldStart, oldEnd] = byteRange(indexed, header[1]!, header[2])
  const [newStart, newEnd] = byteRange(current, header[3]!, header[4])
  const restored = Buffer.concat([current.subarray(0, newStart), indexed.subarray(oldStart, oldEnd), current.subarray(newEnd)])

  const temporary = join(parent, `.better-sidebar-discard-${randomUUID()}`)
  await copyFile(absolute, temporary, constants.COPYFILE_EXCL)
  try {
    await writeFile(temporary, restored)
    const currentIndex = await runGitRaw(root, [...literalPathspec(relative), 'ls-files', '--stage', '-v', '-z', '--', relative])
    if (!currentIndex.stdout.equals(Buffer.from(`H ${mode} ${oldOid} 0\t${relative}\0`))) throw stale()
    const latest = await lstat(absolute)
    if (!latest.isFile() || latest.ino !== file.ino || latest.dev !== file.dev || latest.mode !== file.mode
      || !(await readFile(absolute)).equals(current) || await realpath(parent) !== canonicalParent) throw stale()
    await rename(temporary, absolute)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
