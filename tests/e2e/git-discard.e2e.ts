/**
 * #1371: the unstaged row's in-place discard, end to end.
 *
 * The requirement has three parts that only a real host can prove together:
 *
 * 1. the row's actions are the Source Control pair — discard on the LEFT, stage
 *    on the right (the boxes, not just the DOM order),
 * 2. discarding is destructive and unrecoverable, so it asks FIRST (the file is
 *    untouched while the dialog is open, and Cancel keeps it),
 * 3. it discards only the WORKTREE half: the backend restores the path from the
 *    index, so a file that was staged and then edited again keeps its staged
 *    content and its staged row, and only the unstaged row disappears.
 *
 * An untracked file is a worktree-only change too: after the same confirmation
 * the plugin deletes it, while ignored and tracked content stays untouched.
 *
 * The fixture is a throwaway repository; waits are locator/poll based.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type Locator, type Page } from '@playwright/test'
import { createHostApi, dismissOnboarding, gotoPage, hostRpc, sendFirstMessage } from './host'
import { removeTree } from '../temp-tree'

/** The button's accessible name in either shipped builtin language: the mount
 *  lane does not pin the host's UI language, so the spec reads whichever the
 *  panel rendered instead of assuming one. */
const DISCARD_LABELS = ['Discard changes', '放弃更改']
const STAGE_LABELS = ['Stage', '暂存']
const CANCEL_LABELS = ['Cancel', '取消']

const BASE_BODY = 'export const util = 1\n'
const STAGED_BODY = 'export const util = 2\n'
const DIRTY_BODY = 'export const util = 3\n'

function buildFixture(): { root: string; util: string; status: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'sidebar-git-discard-'))
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Discard fixture')
  git('config', 'user.email', 'discard@example.invalid')
  mkdirSync(join(root, 'src/app'), { recursive: true })
  mkdirSync(join(root, 'docs'), { recursive: true })
  const util = join(root, 'src/app/util.ts')
  writeFileSync(util, BASE_BODY)
  writeFileSync(join(root, 'src/app/main.ts'), 'export const main = 1\n')
  git('add', '.')
  git('commit', '-m', 'base')
  // util.ts is STAGED and then edited again ('MM'): the row whose staged half
  // must survive the discard.
  writeFileSync(util, STAGED_BODY)
  git('add', 'src/app/util.ts')
  writeFileSync(util, DIRTY_BODY)
  // An untracked path is worktree-only too: the row offers the same
  // confirmation-gated discard, which deletes only that untracked file.
  writeFileSync(join(root, 'docs/notes.md'), 'notes\n')
  // `-uall`: a directory holding one untracked file must be reported as that
  // file's path, which is the row path the panel shows.
  return { root, util, status: git('status', '--porcelain', '--untracked-files=all').split('\n') }
}

/** Open the Git guide entry and wait for the SCM body. */
async function openGitPage(page: Page): Promise<void> {
  await expect(page.locator('[data-dsh-better-sidebar]')).toBeAttached({ timeout: 90_000 })
  await dismissOnboarding(page)
  await sendFirstMessage(page)
  await page.locator('[data-sidebar-right-expand]').first().click()
  await page.locator('[data-sidebar-right-guide-entry="git"]').click()
  await expect(page.locator('[data-scm-section="changes"]')).toBeVisible({ timeout: 30_000 })
}

/** One row's direct action buttons, in DOM order. The row's main button carries
 *  `data-path` and no label, so only the actions answer here. */
function labelsOf(row: Locator): Promise<(string | null)[]> {
  return row.locator('button[aria-label]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
}

const namePattern = (labels: string[]): RegExp => new RegExp(`^(${labels.join('|')})$`)

test('the unstaged row discards only its worktree change, and only after confirming', async ({ page }) => {
  const { root, util, status } = buildFixture()
  expect(status).toContain('MM src/app/util.ts')
  expect(status).toContain('?? docs/notes.md')

  const api = await createHostApi()
  const pageErrors: string[] = []
  page.on('pageerror', error => { pageErrors.push(String(error)) })
  try {
    const workspace = await hostRpc<{ workspace: { workspaceId: string } }>(api, 'workspace.create', { path: root })
    const session = await hostRpc<{ sessionId: string }>(api, 'session.create', { workspaceId: workspace.value.workspace.workspaceId })
    expect(session.value.sessionId).toBeTruthy()
    await gotoPage(page)
    await openGitPage(page)

    const row = page.locator('[data-group="unstaged"] [data-row="src/app/util.ts"]')
    await expect(row).toBeVisible()

    // 1. The action pair, in the Source Control order — measured, not assumed.
    const actions = row.locator('button[aria-label]')
    await expect(actions).toHaveCount(2)
    const [discardLabel, stageLabel] = await labelsOf(row)
    expect(DISCARD_LABELS).toContain(discardLabel)
    expect(STAGE_LABELS).toContain(stageLabel)
    const discardBox = await actions.first().boundingBox()
    const stageBox = await actions.last().boundingBox()
    expect(discardBox, 'the discard button has no box').not.toBeNull()
    expect(stageBox, 'the stage button has no box').not.toBeNull()
    expect(discardBox!.x + discardBox!.width, 'discard must sit left of stage').toBeLessThanOrEqual(stageBox!.x)
    expect(Math.abs(discardBox!.y - stageBox!.y), 'the pair shares one band').toBeLessThan(2)
    // One cluster, not two controls: the pair closes the row's 6px flex gap to
    // 2px (a stale 6px is what the review flagged), and both 20px boxes match.
    expect(stageBox!.x - (discardBox!.x + discardBox!.width), 'the pair must read as one cluster').toBeLessThanOrEqual(3)
    expect(Math.abs(discardBox!.width - stageBox!.width), 'both actions keep the same box').toBeLessThan(1)

    // The untracked row carries the same discard/stage pair: its discard
    // deletes the file after the same confirmation instead of restoring it.
    const untracked = page.locator('[data-group="unstaged"] [data-row="docs/notes.md"]')
    await expect(untracked).toBeVisible()
    const [untrackedDiscard, untrackedStage] = await labelsOf(untracked)
    expect(DISCARD_LABELS).toContain(untrackedDiscard)
    expect(untrackedStage).toBe(stageLabel)

    // 2. It asks first; the file is untouched while the dialog is up.
    const dialog = page.getByRole('dialog')
    await actions.first().click()
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('src/app/util.ts')
    expect(readFileSync(util, 'utf8')).toBe(DIRTY_BODY)
    // The dialog's own close control also carries the Cancel label, so the
    // footer's two actions are addressed by their shared footer class.
    const footer = dialog.locator('button[class*="confirmAction"]')
    await expect(footer).toHaveCount(2)
    expect(await footer.first().innerText()).toMatch(namePattern(CANCEL_LABELS))
    expect(await footer.last().innerText()).toMatch(namePattern(DISCARD_LABELS))
    await footer.first().click()
    await expect(dialog).toBeHidden()
    expect(readFileSync(util, 'utf8'), 'Cancel must keep the change').toBe(DIRTY_BODY)

    // 3. Confirm discards the worktree half only: the file returns to the STAGED
    //    content, and the same path keeps its staged row.
    await actions.first().click()
    await expect(dialog).toBeVisible()
    await footer.last().click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => readFileSync(util, 'utf8')).toBe(STAGED_BODY)
    expect(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }))
      .toContain('M  src/app/util.ts')
    await expect(page.locator('[data-group="staged"] [data-row="src/app/util.ts"]')).toBeVisible()
    await expect(page.locator('[data-group="unstaged"] [data-row="src/app/util.ts"]')).toHaveCount(0)

    expect(pageErrors).toEqual([])
  } finally {
    await api.dispose()
  }
})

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
      const session = await hostRpc<{ sessionId: string }>(api, 'session.create', { workspaceId: workspace.workspaceId })
      expect(session.value.sessionId).toBeTruthy()
      await gotoPage(page)
      await openGitPage(page)
      const pane = page.locator('[class*="diffPane"]')
      const changes = page.locator('[data-scm-section="changes"]')
      const unstaged = changes.locator('[data-group="unstaged"]')
      const staged = changes.locator('[data-group="staged"]')
      const dialog = page.getByRole('dialog')
      const footer = dialog.locator('button[class*="confirmAction"]')
      const cancel = footer.first()
      const confirmDiscard = footer.last()
      const hunkDiscard = 'button[aria-label="Discard this hunk"], button[aria-label="撤销此块"]'
      const discardRow = 'button[aria-label="Discard changes"], button[aria-label="放弃更改"]'

      await test.step('Cancel a hunk discard, then confirm and keep the other hunk', async () => {
        await unstaged.locator('[data-path="code.ts"]').click()
        const discard = pane.locator(hunkDiscard)
        await expect(discard).toHaveCount(2)
        await page.screenshot({ path: testInfo.outputPath('hunk-discard-actions.png') })
        await discard.first().click()
        await expect(dialog).toBeVisible()
        expect(read('code.ts')).toBe(changed)
        await cancel.click()
        await expect(dialog).toBeHidden()
        expect(read('code.ts')).toBe(changed)

        await discard.first().click()
        await confirmDiscard.click()
        await expect.poll(() => read('code.ts')).toBe(restored)
        await expect(discard).toHaveCount(1)
        expect(git('write-tree')).toBe(indexBefore)
      })

      await test.step('Restore tracked changes and delete untracked files in one directory', async () => {
        const dir = unstaged.locator('[data-row="draft"]')
        await expect(unstaged.locator('[data-path="draft/keep.ts"]')).toBeVisible()
        await expect(unstaged.locator('[data-path="draft/scratch.ts"]')).toBeVisible()
        await expect(unstaged.locator('[data-path="draft/ignored.log"]')).toHaveCount(0)
        await dir.hover()
        await dir.locator(discardRow).first().click()
        await expect(dialog).toBeVisible()
        expect(read('draft/keep.ts')).toBe('working directory edit\n')
        expect(read('draft/scratch.ts')).toBe('scratch\n')
        await page.screenshot({ path: testInfo.outputPath('directory-discard-confirm.png') })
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
        const discard = row.locator(discardRow)
        await row.hover()
        await discard.click()
        await expect(dialog).toBeVisible()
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
