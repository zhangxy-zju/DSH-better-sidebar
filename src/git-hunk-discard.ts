import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { copyFile, lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { GitCommandError, literalPathspec, repoRoot, runGitRaw } from './git.ts'
import { readHunkDiff, repoRelativePath } from './git-hunks.ts'

interface Coordinates { at: number; count: number }

function stale(message = 'The working file changed. Review the refreshed diff and try again.'): GitCommandError {
  return new GitCommandError(message, 'git-hunk-stale', 'discard hunk')
}
function gitOid(bytes: Buffer, algorithm: 'sha1' | 'sha256'): string {
  const hash = createHash(algorithm)
  hash.update(`blob ${bytes.length}\0`)
  hash.update(bytes)
  return hash.digest('hex')
}
function range(start: string | undefined, count: string | undefined): Coordinates {
  if (start === undefined) throw stale()
  const n = count === undefined ? 1 : Number(count)
  const first = Number(start)
  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(n) || n < 0) throw stale()
  return { at: n === 0 ? first : first - 1, count: n }
}

/** Compose a full-text result from the INDEX, reapplying only the unselected
 *  parts of the checked working-tree patch. This avoids Git apply's ambiguous
 *  use of an existing staged difference as the patch/context identity. */
export async function discardDiffHunk(
  cwd: string,
  path: string,
  hunkSnapshot: string,
  hunkIndex: number,
  selected?: string,
): Promise<void> {
  if (!Number.isSafeInteger(hunkIndex) || hunkIndex < 0) {
    throw new GitCommandError('Invalid hunk index.', 'bad-request', 'discard hunk')
  }
  const root = await repoRoot(cwd, selected)
  const relative = repoRelativePath(root, path)
  const patch = await readHunkDiff(root, join(root, relative), false, root)
  if (patch.hunkSnapshot !== hunkSnapshot) throw stale()
  const identity = /^([0-9a-f]{40}|[a-f0-9]{64})\.\.([0-9a-f]{40}|[a-f0-9]{64}) (100644|100755)$/.exec(hunkSnapshot)
  if (identity === null) throw new GitCommandError('Invalid Git snapshot.', 'bad-request', 'discard hunk')
  const oldOid = identity[1]!
  const newOid = identity[2]!
  const mode = identity[3]!
  const indexedBuffer = (await runGitRaw(root, [...literalPathspec(relative), 'show', `:${relative}`])).stdout
  const absolute = join(root, relative)
  const file = await lstat(absolute)
  const currentBuffer = await readFile(absolute)
  const algorithm = oldOid.length === 64 ? 'sha256' : 'sha1'
  if (!isUtf8(indexedBuffer) || !isUtf8(currentBuffer) || !file.isFile() || file.isSymbolicLink()
    || gitOid(indexedBuffer, algorithm) !== oldOid || gitOid(currentBuffer, algorithm) !== newOid) throw stale()
  const indexed = indexedBuffer.toString('utf8').split('\n')
  const current = currentBuffer.toString('utf8').split('\n')
  const all = patch.diff.split('\n')
  if (all.pop() !== '') throw stale()
  const headings: Array<{ start: number; end: number; old: Coordinates; next: Coordinates }> = []
  for (let at = 4; at < all.length; at += 1) {
    if (!all[at]!.startsWith('@@ ')) continue
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(all[at]!)
    const end = all.findIndex((line, index) => index > at && line.startsWith('@@ '))
    if (m === null) throw stale()
    headings.push({ start: at + 1, end: end === -1 ? all.length : end, old: range(m[1], m[2]), next: range(m[3], m[4]) })
  }
  if (hunkIndex >= headings.length) throw new GitCommandError('Invalid hunk index.', 'bad-request', 'discard hunk')

  let oldAt = 0
  const composed: string[] = []
  let endNewline = indexedBuffer.length > 0 && indexedBuffer[indexedBuffer.length - 1] === 10
  for (const [index, hunk] of headings.entries()) {
    const oldRows: string[] = []
    const newRows: string[] = []
    for (let at = hunk.start; at < hunk.end; at += 1) {
      const line = all[at]!
      if (line.startsWith(' ')) {
        oldRows.push(line.slice(1))
        newRows.push(line.slice(1))
      } else if (line.startsWith('-')) oldRows.push(line.slice(1))
      else if (line.startsWith('+')) newRows.push(line.slice(1))
      else if (line !== '\\ No newline at end of file') throw stale()
    }
    if (oldRows.length !== hunk.old.count || newRows.length !== hunk.next.count) throw stale()
    if (indexed.slice(hunk.old.at, hunk.old.at + hunk.old.count).some((row, i) => row !== oldRows[i])
      || current.slice(hunk.next.at, hunk.next.at + hunk.next.count).some((row, i) => row !== newRows[i])) throw stale()
    composed.push(...indexed.slice(oldAt, hunk.old.at))
    if (index === hunkIndex) {
      composed.push(...indexed.slice(hunk.old.at, hunk.old.at + hunk.old.count))
      if (hunk.old.at + hunk.old.count >= indexed.length - (indexed.at(-1) === '' ? 1 : 0)) {
        endNewline = indexedBuffer.length > 0 && indexedBuffer[indexedBuffer.length - 1] === 10
      }
    } else {
      composed.push(...current.slice(hunk.next.at, hunk.next.at + hunk.next.count))
      if (hunk.next.at + hunk.next.count >= current.length - (current.at(-1) === '' ? 1 : 0)) {
        endNewline = currentBuffer.length > 0 && currentBuffer[currentBuffer.length - 1] === 10
      }
    }
    oldAt = hunk.old.at + hunk.old.count
  }
  composed.push(...indexed.slice(oldAt))
  if (!await matchesIndex(root, relative, oldOid, mode)) throw stale()
  let restored = composed.join('\n')
  if (endNewline && restored !== '' && !restored.endsWith('\n')) restored += '\n'
  const buffer = headings.length === 1 ? indexedBuffer : Buffer.from(restored, 'utf8')
  const temporary = join(dirname(absolute), `.better-sidebar-discard-${randomUUID()}`)
  try {
    await copyFile(absolute, temporary)
    await writeFile(temporary, buffer)
    if (!(await readFile(absolute)).equals(currentBuffer) || !await matchesIndex(root, relative, oldOid, mode)) throw stale()
    await rename(temporary, absolute)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

async function matchesIndex(root: string, relative: string, oid: string, mode: string): Promise<boolean> {
  const { stdout } = await runGitRaw(root, [...literalPathspec(relative), 'ls-files', '--stage', '-v', '-z', '--', relative])
  return stdout.equals(Buffer.from(`H ${mode} ${oid} 0\t${relative}\0`))
}
