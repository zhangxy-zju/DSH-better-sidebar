import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../src/index.ts'
import { readHunkDiff } from '../../src/host/git/git-hunks.ts'
import type { SidebarWebRoute, SidebarWebUpgradeRoute } from '../../src/shared/context-types.ts'
import { removeTree } from '../temp-tree.ts'

interface Response<T = unknown> {
  ok: boolean
  status: number
  value?: T
  error?: { code?: string; message: string }
}

function route(): SidebarWebRoute {
  const routes: SidebarWebRoute[] = []
  const ctx = {
    connection: { admit: () => ({ peer: null }) },
    webServer: {
      register: (entry: SidebarWebRoute) => { routes.push(entry); return () => {} },
      registerUpgrade: (_route: SidebarWebUpgradeRoute) => () => {},
    },
    sessions: { get: () => ({ header: {}, snapshotEvents: () => [] }) },
    tools: { register: () => () => {} },
    effect: (fn: () => void | (() => void)) => { fn() },
    inject: (deps: readonly string[], callback: (sctx: never) => void) => {
      if (deps.includes('connection.authentication')) callback({ connection: { admit: () => ({ peer: null }) } } as never)
      return () => {}
    },
    on: () => () => {},
    get: () => undefined,
  }
  apply(ctx as never)
  return routes.find(entry => entry.path === '/sidebar/api')!
}

async function invoke<T = unknown>(api: SidebarWebRoute, method: string, payload: unknown): Promise<Response<T>> {
  const out = { status: 200, body: '' }
  const request = {
    method: 'POST', url: `/sidebar/api/${method}`, headers: { host: '127.0.0.1:3080' },
    [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(payload)) },
  } as never
  const response = { writeHead: (status: number) => { out.status = status }, end: (body: unknown) => { out.body += String(body) } } as never
  await api.handler(request, response)
  return { ...JSON.parse(out.body) as Response<T>, status: out.status }
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidebar-discard-'))
  const git = (args: string[]): string => execFileSync('git', [
    '-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid.test', ...args,
  ], { encoding: 'utf8' })
  git(['init', '-q', '-b', 'main'])
  mkdirSync(join(root, 'dir'))
  writeFileSync(join(root, 'dir', 'code.ts'), Array.from({ length: 24 }, (_, index) => `const n${index} = ${index}\n`).join(''))
  writeFileSync(join(root, 'dir', 'base.txt'), 'base\n')
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'base'])
  return root
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
}

describe('discard routes preserve files outside the exact destructive scope', () => {
  it('reverses one unstaged hunk without changing the index or replacing an updated file', async () => {
    const root = fixture()
    const api = route()
    const scope = { sessionId: 's-discard', cwd: root }
    try {
      const base = readFileSync(join(root, 'dir', 'code.ts'), 'utf8')
      const changed = base.replace('const n1 = 1\n', 'const n1 = 101\n').replace('const n19 = 19\n', 'const n19 = 119\n')
      writeFileSync(join(root, 'dir', 'code.ts'), changed)
      writeFileSync(join(root, 'dir', 'base.txt'), 'staged\n')
      git(root, 'add', 'dir/base.txt')
      const { value } = await invoke<{ diff: string; hunkSnapshot?: string }>(api, 'git.diff', {
        ...scope, path: 'dir/code.ts', staged: false, includeHunks: true,
      })
      expect(value?.hunkSnapshot).toBeDefined()
      expect(value?.diff.match(/^@@ /gm)).toHaveLength(2)
      const hunkSnapshot = value!.hunkSnapshot
      const payload = { ...scope, path: 'dir/code.ts', staged: false, hunkSnapshot }

      expect(await invoke(api, 'git.apply-hunk', { ...payload, staged: true, discard: true, hunkIndex: 1 }))
        .toMatchObject({ ok: false, status: 400, error: { code: 'bad-request' } })
      expect(await invoke(api, 'git.apply-hunk', { ...payload, discard: true, hunkIndex: 1 })).toMatchObject({ ok: true })
      expect(readFileSync(join(root, 'dir', 'code.ts'), 'utf8')).toBe(base.replace('const n1 = 1\n', 'const n1 = 101\n'))
      expect(readFileSync(join(root, 'dir', 'base.txt'), 'utf8')).toBe('staged\n')
      expect(git(root, 'diff', '--cached', '--', 'dir/base.txt')).toContain('+staged')
      expect((await readHunkDiff(root, 'dir/code.ts', false)).diff).toContain('+const n1 = 101')
      expect((await readHunkDiff(root, 'dir/code.ts', false)).diff).not.toContain('119')

      const latest = `${changed}\nconst newEdit = true\n`
      writeFileSync(join(root, 'dir', 'code.ts'), latest)
      expect(await invoke(api, 'git.apply-hunk', { ...payload, discard: true, hunkIndex: 0 }))
        .toMatchObject({ ok: false, status: 409, error: { code: 'git-hunk-stale' } })
      expect(readFileSync(join(root, 'dir', 'code.ts'), 'utf8')).toBe(latest)
    } finally {
      removeTree(root)
    }
  })

  it.skipIf(process.platform === 'win32')('resolves an aliased repository root under a selected workspace', async () => {
    const root = fixture()
    const api = route()
    const alias = `${root}-alias`
    try {
      symlinkSync(root, alias, 'dir')
      const name = '--测试 [1] alias.txt'
      writeFileSync(join(root, name), 'untracked\n')
      const response = await invoke(api, 'git.discard-untracked', {
        sessionId: 's-alias', cwd: root, repoRoot: root, path: join(alias, name),
      })
      expect(response.ok, JSON.stringify(response.error)).toBe(true)
      expect(response).toMatchObject({ ok: true, value: { ok: true } })
      expect(existsSync(join(root, name))).toBe(false)
      expect(readFileSync(join(root, 'dir', 'base.txt'), 'utf8')).toBe('base\n')
    } finally {
      unlinkSync(alias)
      removeTree(root)
    }
  })

  it('removes only untracked files, even inside a mixed directory', async () => {
    const root = fixture()
    const api = route()
    const scope = { sessionId: 's-untracked', cwd: root }
    try {
      writeFileSync(join(root, 'dir', 'code.ts'), 'working-tree edit\n')
      writeFileSync(join(root, 'dir', 'base.txt'), 'staged\n')
      git(root, 'add', 'dir/base.txt')
      mkdirSync(join(root, 'dir', 'untracked', 'deep'), { recursive: true })
      writeFileSync(join(root, 'dir', 'untracked', 'a.ts'), 'temporary\n')
      writeFileSync(join(root, 'dir', 'untracked', 'deep', 'b.ts'), 'temporary\n')
      writeFileSync(join(root, 'dir', 'untracked', 'ignored.log'), 'ignored\n')
      mkdirSync(join(root, '.git', 'info'), { recursive: true })
      appendFileSync(join(root, '.git', 'info', 'exclude'), '\ndir/untracked/ignored.log\n')

      expect(await invoke(api, 'git.discard-untracked', { ...scope, path: 'dir/untracked' })).toMatchObject({ ok: true, value: { ok: true } })
      expect(existsSync(join(root, 'dir', 'untracked', 'a.ts'))).toBe(false)
      expect(existsSync(join(root, 'dir', 'untracked', 'deep', 'b.ts'))).toBe(false)
      expect(readFileSync(join(root, 'dir', 'untracked', 'ignored.log'), 'utf8')).toBe('ignored\n')
      expect(readFileSync(join(root, 'dir', 'code.ts'), 'utf8')).toBe('working-tree edit\n')
      expect(readFileSync(join(root, 'dir', 'base.txt'), 'utf8')).toBe('staged\n')
      expect(git(root, 'diff', '--cached', '--', 'dir/base.txt')).toContain('+staged')
      expect(await invoke(api, 'git.discard-untracked', { ...scope, path: 'dir/untracked' }))
        .toMatchObject({ ok: false, status: 409, error: { code: 'git-discard-stale' } })

      writeFileSync(join(root, '--测试 [1] name.txt'), 'untracked\n')
      expect(await invoke(api, 'git.discard-untracked', { ...scope, path: join(root, '--测试 [1] name.txt') })).toMatchObject({ ok: true })
      expect(existsSync(join(root, '--测试 [1] name.txt'))).toBe(false)
      expect(readFileSync(join(root, 'dir', 'base.txt'), 'utf8')).toBe('staged\n')
    } finally {
      removeTree(root)
    }
  })
})
