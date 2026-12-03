import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { createHostApi, gotoPage, hostRpc } from './host'
import { removeTree } from '../temp-tree'

/** Real host + real package + real Git: file/directory discard never becomes
 *  a reset. Untracked deletion has a different explicit warning; protected
 *  artifacts are actually readable on disk after the UI operation finishes. */
test('Git confirms hunk discard and preserves staged, unrelated and ignored files', async ({ page }, testInfo) => {
  const scratch = mkdtempSync(join(tmpdir(), 'sidebar-discard-e2e-'))
  const work = join(scratch, 'work')
  const git = (...args: string[]): string => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim()
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' })
    mkdirSync(join(work, 'draft'), { recursive: true })
    const base = Array.from({ length: 24 }, (_, i) => `export const item${i} = ${i}\n`).join('')
    writeFileSync(join(work, 'code.ts'), base)
    writeFileSync(join(work, 'keep.ts'), 'base\n')
    writeFileSync(join(work, 'draft', 'keep.ts'), 'base\n')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=f@invalid.test', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base')
    const before = git('rev-parse', 'HEAD')
    writeFileSync(join(work, 'keep.ts'), 'staged\n')
    git('add', 'keep.ts')
    const changed = base.replace('item1 = 1\n', 'item1 = 101\n').replace('item18 = 18\n', 'item18 = 118\n')
    writeFileSync(join(work, 'code.ts'), changed)
    const codeBefore = git('diff', '--', 'code.ts')
    const indexBefore = git('show', ':keep.ts')

    const api = await createHostApi()
    try {
      const { value: { workspace } } = await hostRpc<{ workspace: { workspaceId: string } }>(api, 'workspace.create', { path: work })
      await hostRpc(api, 'session.create', { workspaceId: workspace.workspaceId })
      await gotoPage(page)
      await page.getByRole('tab', { name: 'Changes', exact: true }).click()
      const changes = page.locator('[data-scm-section="changes"]')
      await changes.getByRole('tab', { name: 'Git', exact: true }).click()
      const pane = page.locator('[class*="diffPane"]')
      const codeRow = page.locator('[data-group="unstaged"] [data-path="code.ts"]')
      await codeRow.click()
      const discard = pane.getByRole('button', { name: 'Discard this hunk', exact: true })
      await expect(discard).toHaveCount(2)
      await discard.nth(0).click()
      await expect(page.getByRole('dialog')).toContainText('Discard selected hunk')
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
      expect(git('diff', '--', 'code.ts')).toBe(codeBefore)
      expect(readFileSync(join(work, 'code.ts'), 'utf8')).toBe(changed)
      await discard.nth(0).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Discard this hunk', exact: true }).click()
      await expect(pane.locator('[role="status"]').filter({ hasText: 'Hunk discarded' })).toBeVisible()
      const restored = base.replace('item18 = 18\n', 'item18 = 118\n')
      expect(readFileSync(join(work, 'code.ts'), 'utf8')).toBe(restored)
      expect(git('rev-parse', 'HEAD')).toBe(before)
      expect(git('show', ':keep.ts')).toBe(indexBefore)

      writeFileSync(join(work, 'draft', 'keep.ts'), 'working change\n')
      writeFileSync(join(work, 'draft', 'scratch.ts'), 'scratch\n')
      writeFileSync(join(work, 'draft', 'ignored.log'), 'ignored\n')
      writeFileSync(join(work, 'unrelated.ts'), 'unrelated\n')
      await expect(page.locator('[data-group="unstaged"] [data-path="draft/scratch.ts"]')).toBeVisible()
      const dir = page.locator('[data-group="unstaged"] [data-row="draft"]')
      await dir.scrollIntoViewIfNeeded()
      await dir.hover()
      await dir.getByRole('button', { name: 'Discard changes', exact: true }).click()
      const confirmDir = page.getByRole('dialog').getByRole('button', { name: 'Discard changes', exact: true })
      await expect(confirmDir).toBeVisible()
      await pane.screenshot({ path: testInfo.outputPath('directory-discard-confirm.png') })
      expect(readFileSync(join(work, 'draft', 'scratch.ts'), 'utf8')).toBe('scratch\n')
      await confirmDir.click()
      await expect(page.locator('[data-group="unstaged"] [data-path="draft/scratch.ts"]')).toHaveCount(0)
      expect(readFileSync(join(work, 'draft', 'keep.ts'), 'utf8')).toBe('base\n')
      expect(existsSync(join(work, 'draft', 'scratch.ts'))).toBe(false)
      expect(readFileSync(join(work, 'draft', 'ignored.log'), 'utf8')).toBe('ignored\n')
      expect(readFileSync(join(work, 'unrelated.ts'), 'utf8')).toBe('unrelated\n')
      expect(git('show', ':keep.ts')).toBe(indexBefore)
      await page.screenshot({ path: testInfo.outputPath('after-directed-discard.png') })
    } finally {
      await api.dispose()
    }
  } finally {
    removeTree(scratch)
  }
})
