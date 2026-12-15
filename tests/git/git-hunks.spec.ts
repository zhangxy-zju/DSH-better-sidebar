/**
 * System Git stages or reverses one displayed unified hunk in the index.
 * Native snapshots fence stale content. Worktree bytes, other hunks, other
 * files and index modes survive. Unsupported diffs still return preview text.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyDiffHunk, readHunkDiff } from '../../src/host/git/git-hunks.ts'
import { discardDiffHunk } from '../../src/host/git/git-hunk-discard.ts'
import { removeTree } from '../temp-tree.ts'

const FILE = 'tracked.txt'
const BASE = Array.from({ length: 48 }, (_, index) => `Line ${index + 1}\n`).join('')
const FIRST = BASE.replace('Line 2\n', 'Line 2\nFirst insertion\n')
const SECOND = BASE.replace('Line 40\n', 'Second change\n')
const BOTH = FIRST.replace('Line 40\n', 'Second change\n')

let repo: string

function git(args: string[], input?: string): string {
  return execFileSync('git', [
    '-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Better Sidebar test', '-c', 'user.email=test@dsh.invalid',
    '--literal-pathspecs', ...args,
  ], { encoding: 'utf8', input })
}

function write(file: string, content: string | Buffer): void {
  writeFileSync(join(repo, file), content)
}

function commitBase(files: Record<string, string | Buffer>): void {
  for (const [file, content] of Object.entries(files)) write(file, content)
  git(['add', '-A'])
  git(['commit', '-qm', 'base'])
}

async function snapshot(path: string, staged: boolean): Promise<{ diff: string; hunkSnapshot: string }> {
  const result = await readHunkDiff(repo, path, staged)
  expect(result.hunkSnapshot).toBeDefined()
  return { diff: result.diff, hunkSnapshot: result.hunkSnapshot! }
}

beforeEach(() => {
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-sidebar-hunks-')))
  git(['init', '-q'])
  git(['config', 'core.autocrlf', 'false'])
  git(['config', 'core.hooksPath', '/dev/null'])
})

afterEach(() => {
  vi.unstubAllEnvs()
  removeTree(repo)
})

describe('Git hunk application', () => {
  it('stages and unstages the second displayed hunk independently of an earlier insertion', async () => {
    const other = 'other.txt'
    commitBase({ [FILE]: BASE, [other]: 'base\n' })
    // File mode is native index metadata. Keep unrelated staged changes and
    // modes intact while the target itself carries both staged and unstaged edits.
    write(other, 'already staged\n')
    git(['add', '--', other])
    git(['update-index', '--chmod=+x', '--', other])
    const otherEntry = git(['ls-files', '--stage', '--', other])
    write(FILE, BOTH)

    const unstaged = await snapshot(FILE, false)
    expect(unstaged.diff.match(/^@@ /gm)).toHaveLength(2)
    expect(unstaged.hunkSnapshot).toBe(`${git(['rev-parse', `:${FILE}`]).trim()}..${git(['hash-object', FILE]).trim()} 100644`)
    expect(await snapshot(join(repo, FILE), false)).toEqual(unstaged)
    await applyDiffHunk(repo, FILE, false, unstaged.hunkSnapshot, 1)
    expect(git(['show', `:${FILE}`])).toBe(SECOND)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(BOTH)
    expect((await snapshot(FILE, false)).diff).toContain('+First insertion\n')
    expect((await snapshot(FILE, true)).diff).toContain('+Second change\n')
    await expect(applyDiffHunk(repo, FILE, false, unstaged.hunkSnapshot, 1))
      .rejects.toMatchObject({ code: 'git-hunk-stale' })

    git(['add', '--', FILE])
    const staged = await snapshot(FILE, true)
    const worktreeOnly = BOTH.replace('Second change', 'Worktree-only edit at the selected hunk')
    write(FILE, worktreeOnly)
    await applyDiffHunk(repo, FILE, true, staged.hunkSnapshot, 1)
    expect(git(['show', `:${FILE}`])).toBe(FIRST)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(worktreeOnly)
    expect(git(['ls-files', '--stage', '--', other])).toBe(otherEntry)
  })

  it('discards only the selected working-tree hunk and keeps the index and other edits', async () => {
    commitBase({ [FILE]: BASE, 'other.txt': 'base\n' })
    write('other.txt', 'staged\n')
    git(['add', '--', 'other.txt'])
    const otherIndex = git(['ls-files', '--stage', '--', 'other.txt'])
    write(FILE, SECOND)
    git(['add', '--', FILE])
    const staged = await snapshot(FILE, true)
    write(FILE, BOTH)
    const before = await snapshot(FILE, false)
    const indexBefore = git(['ls-files', '--stage', '--', FILE])

    await discardDiffHunk(repo, FILE, before.hunkSnapshot, 0)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(SECOND)
    expect(git(['show', `:${FILE}`])).toBe(SECOND)
    expect(git(['ls-files', '--stage', '--', FILE])).toBe(indexBefore)
    expect(git(['ls-files', '--stage', '--', 'other.txt'])).toBe(otherIndex)
    expect((await readHunkDiff(repo, FILE, true)).diff).toBe(staged.diff)
    expect((await readHunkDiff(repo, FILE, false)).hunkSnapshot).toBeUndefined()

    // A different edit after taking the snapshot blocks the destructive action.
    write(FILE, FIRST)
    await expect(discardDiffHunk(repo, FILE, before.hunkSnapshot, 1)).rejects.toMatchObject({ code: 'git-hunk-stale' })
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(FIRST)
  })

  it('preserves the final newline state of an unselected hunk', async () => {
    commitBase({ [FILE]: BASE })
    const withoutFinalNewline = FIRST.slice(0, -1)
    write(FILE, withoutFinalNewline)
    const before = await snapshot(FILE, false)
    expect(before.diff.match(/^@@ /gm)).toHaveLength(2)
    await discardDiffHunk(repo, FILE, before.hunkSnapshot, 0)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(BASE.slice(0, -1))
    expect(git(['show', `:${FILE}`])).toBe(BASE)
  })

  it('rejects a stale snapshot when either displayed side changes outside the selected hunk', async () => {
    commitBase({ [FILE]: BASE })
    write(FILE, FIRST)
    const unstaged = await snapshot(FILE, false)
    write(FILE, BOTH)
    await expect(applyDiffHunk(repo, FILE, false, unstaged.hunkSnapshot, 0))
      .rejects.toMatchObject({ code: 'git-hunk-stale' })
    expect(git(['show', `:${FILE}`])).toBe(BASE)

    write(FILE, FIRST)
    git(['add', '--', FILE])
    const staged = await snapshot(FILE, true)
    write(FILE, BOTH)
    git(['add', '--', FILE])
    await expect(applyDiffHunk(repo, FILE, true, staged.hunkSnapshot, 0))
      .rejects.toMatchObject({ code: 'git-hunk-stale' })
    expect(git(['show', `:${FILE}`])).toBe(BOTH)
  })

  it('rejects arbitrary patch text and invalid ordinals or paths', async () => {
    commitBase({ [FILE]: BASE })
    write(FILE, FIRST)
    const { diff, hunkSnapshot } = await snapshot(FILE, false)
    await expect(applyDiffHunk(repo, FILE, false, diff, 0)).rejects.toMatchObject({ code: 'bad-request' })
    for (const index of [-1, 0.5, 1, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(applyDiffHunk(repo, FILE, false, hunkSnapshot, index)).rejects.toMatchObject({ code: 'bad-request' })
    }
    await expect(applyDiffHunk(repo, '../tracked.txt', false, hunkSnapshot, 0)).rejects.toMatchObject({ code: 'bad-request' })
    expect(git(['show', `:${FILE}`])).toBe(BASE)
  })

  it('reports a failed index update as stale without changing index content', async () => {
    commitBase({ [FILE]: BASE })
    write(FILE, FIRST)
    const { hunkSnapshot } = await snapshot(FILE, false)
    write('.git/index.lock', '')
    await expect(applyDiffHunk(repo, FILE, false, hunkSnapshot, 0)).rejects.toMatchObject({ code: 'git-hunk-stale' })
    expect(git(['show', `:${FILE}`])).toBe(BASE)
  })

  it('isolates a literal path with whitespace, brackets, Unicode and a leading option prefix', async () => {
    const name = '--测试 [1] name.txt'
    const neighbor = '--测试 1 name.txt'
    commitBase({ [name]: BASE, [neighbor]: BASE })
    write(name, FIRST)
    write(neighbor, SECOND)
    const { hunkSnapshot } = await snapshot(name, false)
    await applyDiffHunk(repo, name, false, hunkSnapshot, 0)
    expect(git(['show', `:${name}`])).toBe(FIRST)
    expect(git(['show', `:${neighbor}`])).toBe(BASE)
    expect(readFileSync(join(repo, neighbor), 'utf8')).toBe(SECOND)
  })

  it.skipIf(process.platform === 'win32')('applies the native C-quoted filename with tabs and newlines', async () => {
    const name = '文件\tline\nbreak.txt'
    commitBase({ [name]: BASE })
    write(name, FIRST)
    const { diff, hunkSnapshot } = await snapshot(name, false)
    expect(diff).toContain('文件\\tline\\nbreak.txt')
    await applyDiffHunk(repo, name, false, hunkSnapshot, 0)
    expect(git(['show', `:${name}`])).toBe(FIRST)
  })

  it('preserves CRLF, spaces and missing-final-newline markers under Git config overrides', async () => {
    const crlf = (text: string): string => text.trimEnd().replaceAll('\n', '\r\n')
    const base = crlf(BASE.replace('Line 39\n', '\n'))
    const first = crlf(FIRST.replace('Line 39\n', '\n'))
    const both = first.replace('Line 48', 'Edited \ufffd  ')
    commitBase({ [FILE]: base })
    git(['config', 'diff.noprefix', 'true'])
    git(['config', 'diff.interHunkContext', '100'])
    git(['config', 'diff.suppressBlankEmpty', 'true'])
    git(['config', 'apply.whitespace', 'fix'])
    git(['config', 'apply.ignoreWhitespace', 'change'])
    vi.stubEnv('GIT_DIFF_OPTS', '--unified=0')
    write(FILE, both)

    const { diff, hunkSnapshot } = await snapshot(FILE, false)
    expect(diff).toContain('--- a/tracked.txt\n+++ b/tracked.txt\n')
    expect(diff).toContain(' Line 47\r\n')
    expect(diff).toContain('\\ No newline at end of file\n')
    expect(diff.match(/^@@ /gm)).toHaveLength(2)
    await applyDiffHunk(repo, FILE, false, hunkSnapshot, 1)
    expect(git(['show', `:${FILE}`])).toBe(base.replace('Line 48', 'Edited \ufffd  '))
    git(['add', '--', FILE])
    const staged = await snapshot(FILE, true)
    await applyDiffHunk(repo, FILE, true, staged.hunkSnapshot, 1)
    expect(git(['show', `:${FILE}`])).toBe(first)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(both)
    const changed = base.replace('Line 40\r\n', 'Other change\r\n')
    write(FILE, changed)
    const discarded = await snapshot(FILE, false)
    await discardDiffHunk(repo, FILE, discarded.hunkSnapshot, 0)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(first.replace('Line 40\r\n', 'Other change\r\n'))
    expect(git(['show', `:${FILE}`])).toBe(first)
  })

  it.each([
    ['empty to text', '', 'new text\n'],
    ['text to empty', 'prior text\n', ''],
  ])('supports a zero-length hunk side for a tracked file (%s)', async (_title, before, after) => {
    commitBase({ [FILE]: before })
    write(FILE, after)
    await applyDiffHunk(repo, FILE, false, (await snapshot(FILE, false)).hunkSnapshot, 0)
    expect(git(['show', `:${FILE}`])).toBe(after)
    await applyDiffHunk(repo, FILE, true, (await snapshot(FILE, true)).hunkSnapshot, 0)
    expect(git(['show', `:${FILE}`])).toBe(before)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(after)
    const discarded = await snapshot(FILE, false)
    await discardDiffHunk(repo, FILE, discarded.hunkSnapshot, 0)
    expect(git(['show', `:${FILE}`])).toBe(before)
    expect(readFileSync(join(repo, FILE), 'utf8')).toBe(before)
  })
})

describe('diffs without hunk actions', () => {
  it('keeps previews for structural changes and binary files', async () => {
    const missing = 'deleted.txt'
    const added = 'added.txt'
    const binary = 'binary.dat'
    const mode = 'mode.txt'
    commitBase({ [missing]: 'base\n', [mode]: 'base\n', [binary]: Buffer.from([0, 1, 2]) })
    unlinkSync(join(repo, missing))
    write(added, 'new file\n')
    write(binary, Buffer.from([0, 3, 2]))
    write(mode, 'text and mode changed\n')
    const deletion = await readHunkDiff(repo, missing, false)
    expect(deletion.diff).toContain('+++ /dev/null')
    expect(deletion.hunkSnapshot).toBeUndefined()
    git(['add', '-N', '--', added])
    expect((await readHunkDiff(repo, added, false)).hunkSnapshot).toBeUndefined()
    git(['add', '-A'])
    git(['update-index', '--chmod=+x', '--', mode])
    for (const file of [missing, added, binary, mode]) {
      const result = await readHunkDiff(repo, file, true)
      expect(result.diff).not.toBe('')
      expect(result.hunkSnapshot).toBeUndefined()
    }
  })

  it('retains the configured text conversion preview for a native binary diff', async () => {
    const file = 'fixture.bin'
    commitBase({ '.gitattributes': '*.bin diff=fixture\n', [file]: Buffer.from([0, 1]) })
    git(['config', 'diff.fixture.textconv', `node -p "[...require('node:fs').readFileSync(process.argv[1])].join(',')"`])
    write(file, Buffer.from([0, 2]))
    const result = await readHunkDiff(repo, file, false)
    expect(result.diff).toContain('-0,1\n+0,2\n')
    expect(result.hunkSnapshot).toBeUndefined()
  })

  it('omits a snapshot for lossy UTF-8 and directory pathspecs', async () => {
    mkdirSync(join(repo, 'dir'))
    const scoped = 'dir/tracked.txt'
    commitBase({ [FILE]: BASE, [scoped]: BASE })
    write(FILE, Buffer.from([0xe9, 10]))
    const lossy = await readHunkDiff(repo, FILE, false)
    expect(lossy.diff).toContain('+\ufffd\n')
    expect(lossy.hunkSnapshot).toBeUndefined()
    write(scoped, FIRST)
    const directory = await readHunkDiff(repo, 'dir', false)
    expect(directory.diff).toContain('+First insertion\n')
    expect(directory.hunkSnapshot).toBeUndefined()
  })

  it('omits a snapshot for a path with an unmerged index entry', async () => {
    commitBase({ [FILE]: BASE })
    write(FILE, FIRST)
    const baseOid = git(['rev-parse', `HEAD:${FILE}`]).trim()
    const editOid = git(['hash-object', '-w', FILE]).trim()
    git(['update-index', '--index-info'], [
      `0 ${'0'.repeat(baseOid.length)}\t${FILE}`,
      `100644 ${baseOid} 1\t${FILE}`,
      `100644 ${baseOid} 2\t${FILE}`,
      `100644 ${editOid} 3\t${FILE}`,
      '',
    ].join('\n'))
    expect((await readHunkDiff(repo, FILE, true)).hunkSnapshot).toBeUndefined()
    expect((await readHunkDiff(repo, FILE, false)).hunkSnapshot).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('omits a snapshot for a text-like symlink change', async () => {
    symlinkSync('old-target', join(repo, 'link'))
    git(['add', '--', 'link'])
    git(['commit', '-qm', 'symlink base'])
    unlinkSync(join(repo, 'link'))
    symlinkSync('new-target', join(repo, 'link'))
    const worktree = await readHunkDiff(repo, 'link', false)
    expect(worktree.diff).toContain('+new-target\n')
    expect(worktree.hunkSnapshot).toBeUndefined()
    git(['add', '--', 'link'])
    expect((await readHunkDiff(repo, 'link', true)).hunkSnapshot).toBeUndefined()
  })

  it('fences staged entries whose index flags would be lost by git apply', async () => {
    commitBase({ [FILE]: BASE })
    write(FILE, FIRST)
    git(['add', '--', FILE])
    const { hunkSnapshot } = await snapshot(FILE, true)
    git(['update-index', '--assume-unchanged', '--', FILE])
    expect((await readHunkDiff(repo, FILE, true)).hunkSnapshot).toBeUndefined()
    await expect(applyDiffHunk(repo, FILE, true, hunkSnapshot, 0)).rejects.toMatchObject({ code: 'git-hunk-stale' })
    expect(git(['show', `:${FILE}`])).toBe(FIRST)
    expect(git(['ls-files', '-v', '--', FILE])).toBe(`h ${FILE}\n`)
  })
})
