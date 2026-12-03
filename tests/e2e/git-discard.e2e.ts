import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { createHostApi, gotoPage, hostRpc } from './host'
import { openGitPage } from './git-navigation.ts'
import { removeTree } from '../temp-tree'

/** Real host and real Git. Each confirmed operation affects only its selected
 * target and preserves HEAD, the index, ignored files, and unrelated changes. */
test('Git confirms hunk, mixed directory and untracked file discard', async ({ page }, testInfo) => {
  const scratch = mkdtempSync(join(process.env.DSH_E2E_WORKSPACE ?? tmpdir(), 'sidebar-discard-e2e-'))
  const work = join(scratch, 'work')
  const git = (...args: string[]): string => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim()
  const read = (path: string): string => readFileSync(join(work, path), 'utf8')
  const write = (path: string, content: string): void => { writeFileSync(join(work, path), content) }
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' })
    git('config', 'core.autocrlf', 'false')
    mkdirSync(join(work, 'draft'), { recursive: true })
    const base = Array.from({ length: 24 }, (_, i) => `export const item${i} = ${i}\n`).join('')
    write('.gitignore', '/draft/ignored.log\n')
    write('code.ts', base)
    write('keep.ts', 'base\n')
    write('draft/keep.ts', 'base\n')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=f@invalid.test', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base')
    const headBefore = git('rev-parse', 'HEAD')
    write('keep.ts', 'staged\n')
    write('draft/keep.ts', 'staged directory edit\n')
    git('add', 'keep.ts', 'draft/keep.ts')
    const indexBefore = git('write-tree')
    const restored = base.replace('item18 = 18\n', 'item18 = 118\n')
    const changed = restored.replace('item1 = 1\n', 'item1 = 101\n')
    write('code.ts', changed)
    write('draft/keep.ts', 'working directory edit\n')
    write('draft/scratch.ts', 'scratch\n')
    write('draft/ignored.log', 'ignored\n')
    write('single.ts', 'single\n')
    write('unrelated.ts', 'unrelated\n')
    expect(git('check-ignore', '--', 'draft/ignored.log')).toBe('draft/ignored.log')

    const api = await createHostApi()
    try {
      const { value: { workspace } } = await hostRpc<{ workspace: { workspaceId: string } }>(api, 'workspace.create', { path: work })
      const { value: { sessionId } } = await hostRpc<{ sessionId: string }>(api, 'session.create', { workspaceId: workspace.workspaceId })
      await gotoPage(page)
      const panel = await openGitPage(page, { workspaceId: workspace.workspaceId, sessionId })
      const pane = panel.locator('[class*="diffPane"]')
      const changes = panel.locator('[data-scm-section="changes"]')
      const unstaged = changes.locator('[data-group="unstaged"]')
      const staged = changes.locator('[data-group="staged"]')
      const dialog = page.getByRole('dialog')
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true }).filter({ hasText: /^Cancel$/ })
      const confirmDiscard = dialog.getByRole('button', { name: 'Discard changes', exact: true })

      await test.step('Cancel a hunk discard, then confirm and keep the other hunk', async () => {
        await unstaged.locator('[data-path="code.ts"]').click()
        const discard = pane.getByRole('button', { name: 'Discard this hunk', exact: true })
        await expect(discard).toHaveCount(2)
        await page.screenshot({ path: testInfo.outputPath('hunk-discard-actions.png') })
        await discard.first().click()
        await expect(dialog).toContainText('Discard selected hunk')
        expect(read('code.ts')).toBe(changed)
        await cancel.click()
        await expect(dialog).toBeHidden()
        expect(read('code.ts')).toBe(changed)

        await discard.first().click()
        await dialog.getByRole('button', { name: 'Discard this hunk', exact: true }).click()
        await expect(pane.getByRole('status').filter({ hasText: 'Hunk discarded' })).toBeVisible()
        await expect(discard).toHaveCount(1)
        expect(read('code.ts')).toBe(restored)
        expect(git('write-tree')).toBe(indexBefore)
      })

      await test.step('Restore tracked changes and delete untracked files in one directory', async () => {
        const dir = unstaged.locator('[data-row="draft"]')
        await expect(unstaged.locator('[data-path="draft/keep.ts"]')).toBeVisible()
        await expect(unstaged.locator('[data-path="draft/scratch.ts"]')).toBeVisible()
        await expect(unstaged.locator('[data-path="draft/ignored.log"]')).toHaveCount(0)
        await dir.hover()
        await dir.getByRole('button', { name: 'Discard changes', exact: true }).click()
        await expect(dialog).toContainText('worktree changes of "draft"')
        await expect(dialog).toContainText('Permanently delete the untracked files in "draft"')
        await page.screenshot({ path: testInfo.outputPath('directory-discard-confirm.png') })
        expect(read('draft/keep.ts')).toBe('working directory edit\n')
        expect(read('draft/scratch.ts')).toBe('scratch\n')
        await confirmDiscard.click()
        await expect(dir).toHaveCount(0)
        await expect(staged.locator('[data-path="draft/keep.ts"]')).toBeVisible()
        expect(read('draft/keep.ts')).toBe('staged directory edit\n')
        expect(existsSync(join(work, 'draft/scratch.ts'))).toBe(false)
        expect(read('draft/ignored.log')).toBe('ignored\n')
        expect(read('single.ts')).toBe('single\n')
      })

      await test.step('Require explicit confirmation before deleting a single untracked file', async () => {
        const row = unstaged.locator('[data-row="single.ts"]')
        const discard = row.getByRole('button', { name: 'Discard changes', exact: true })
        await row.hover()
        await discard.click()
        await expect(dialog).toContainText('Permanently delete the untracked files in "single.ts"')
        await expect(dialog).toContainText('Recovery is not guaranteed')
        expect(read('single.ts')).toBe('single\n')
        await cancel.click()
        await expect(dialog).toBeHidden()
        await expect(row).toBeVisible()
        expect(read('single.ts')).toBe('single\n')

        await row.hover()
        await discard.click()
        await page.screenshot({ path: testInfo.outputPath('untracked-discard-confirm.png') })
        await confirmDiscard.click()
        await expect(row).toHaveCount(0)
        expect(existsSync(join(work, 'single.ts'))).toBe(false)
      })

      expect(read('code.ts')).toBe(restored)
      expect(read('keep.ts')).toBe('staged\n')
      expect(read('unrelated.ts')).toBe('unrelated\n')
      expect(read('draft/ignored.log')).toBe('ignored\n')
      expect(git('write-tree')).toBe(indexBefore)
      expect(git('rev-parse', 'HEAD')).toBe(headBefore)
      await page.screenshot({ path: testInfo.outputPath('after-directed-discard.png') })
    } finally {
      await api.dispose()
    }
  } finally {
    removeTree(scratch)
  }
})
