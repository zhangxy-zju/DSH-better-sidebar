import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { createHostApi, dismissOnboarding, gotoPage, hostRpc, sendFirstMessage } from './host'
import { removeTree } from '../temp-tree'

/**
 * A SELECTED change row must stay an in-flow 28px band inside its own
 * `[data-group]` (the "staging area misaligned" report).
 *
 * The regression: a dangling selector list in `changes.module.css` (the
 * selected-row / `::before` selectors left without a declaration block, a
 * comment sitting between the trailing comma and `.guide`) joined the three
 * selected selectors onto the indent-guide rule. Every `[data-selected]` row
 * therefore inherited `position: absolute; top: 0; bottom: 0; width: 0;
 * border-left: 1px solid var(--dsw-alias-border-l1)` — it left its group,
 * stretched over the panel (28px → the panel's full height), collapsed to zero
 * width and painted the guide's pale hairline.
 *
 * jsdom cannot observe any of that (no layout engine — `tests/changes-tab.spec.tsx`
 * pins the sheet's dock/scroll rules as text instead), so this lane asserts the
 * RENDERED geometry of the selected row: computed `position`, width, the 28px
 * band height, its box inside its `[data-group]` and inside the changes
 * section, no borrowed `border-left`, and no overlap with the docked footer or
 * the preview pane. Waits are locator/poll based — no fixed sleeps.
 */

/** The fixture's porcelain states: a conflicted path, a path staged AND then
 *  edited (one row in each band), and an untracked file. */
function buildFixture(): { root: string; status: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'sidebar-git-layout-'))
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Layout fixture')
  git('config', 'user.email', 'layout@example.invalid')
  mkdirSync(join(root, 'src/app'), { recursive: true })
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'src/app/main.ts'), 'export const main = 1\n')
  writeFileSync(join(root, 'src/app/util.ts'), 'export const util = 1\n')
  writeFileSync(join(root, 'docs/readme.md'), '# readme\n')
  git('add', '.')
  git('commit', '-m', 'base')
  // The conflict that produces the Merge band.
  git('checkout', '-b', 'side')
  writeFileSync(join(root, 'src/app/main.ts'), 'export const main = 99\n')
  git('add', '.')
  git('commit', '-m', 'side change')
  git('checkout', 'main')
  writeFileSync(join(root, 'src/app/main.ts'), 'export const main = 100\n')
  git('add', '.')
  git('commit', '-m', 'main change')
  try { git('merge', '--no-ff', 'side', '-m', 'merge') } catch { /* the conflict is the point */ }
  // util.ts is STAGED and then edited again: 'MM' ⇒ one row in the Staged band
  // and one in the Changes band, which is what makes the band distinction
  // observable at all.
  writeFileSync(join(root, 'src/app/util.ts'), 'export const util = 2\nexport const more = 3\n')
  git('add', 'src/app/util.ts')
  writeFileSync(join(root, 'src/app/util.ts'), 'export const util = 5\n')
  writeFileSync(join(root, 'docs/notes.md'), 'notes\n')
  return { root, status: git('status', '--porcelain').split('\n') }
}

/** The one selection the probe expects, or null before anything is clicked. */
interface SelectedRow { group: string; path: string }

/**
 * Geometry verdict for EVERY change row, plus the selected row's own computed
 * style. Returns human reasons (empty = pass), so a failing `expect.poll` names
 * the row and the measurement instead of a bare timeout.
 */
function rowGeometryProblems(page: Page, expected: SelectedRow | null): Promise<string[]> {
  return page.evaluate((target) => {
    const problems: string[] = []
    const view = document.defaultView
    if (view === null) return ['no browsing context']
    const changes = document.querySelector('[data-scm-section="changes"]')
    if (changes === null) return ['no [data-scm-section="changes"]']
    const changesBox = changes.getBoundingClientRect()
    const footer = document.querySelector('[data-git-footer]')?.getBoundingClientRect() ?? null
    const pane = document.querySelector('[class*="diffPane"]')?.getBoundingClientRect() ?? null
    const rows = [...document.querySelectorAll<HTMLElement>('[data-scm-section="changes"] [data-row]')]
    if (rows.length === 0) problems.push('no change rows rendered')
    for (const row of rows) {
      const group = row.closest('[data-group]')
      const name = row.getAttribute('data-row') ?? '?'
      const band = group?.getAttribute('data-group') ?? null
      const label = `${band ?? 'no-group'}/${name}`
      if (group === null) { problems.push(`${label}: not inside a [data-group]`); continue }
      const box = row.getBoundingClientRect()
      const style = view.getComputedStyle(row)
      // The regression's signature: the row borrowed the `.guide` box rule.
      if (style.position !== 'relative') problems.push(`${label}: computed position is ${style.position}, expected relative`)
      if (style.width === '0px' || Math.round(box.width) < 100) problems.push(`${label}: width ${style.width} (${String(Math.round(box.width))}px)`)
      if (style.borderLeftWidth !== '0px') problems.push(`${label}: borrowed border-left ${style.borderLeftWidth} ${style.borderLeftStyle} ${style.borderLeftColor}`)
      if (Math.abs(box.height - 28) > 1) problems.push(`${label}: height ${String(Math.round(box.height))}, expected the 28px band`)
      const groupBox = group.getBoundingClientRect()
      if (box.top < groupBox.top - 1 || box.bottom > groupBox.bottom + 1) {
        problems.push(`${label}: box ${String(Math.round(box.top))}..${String(Math.round(box.bottom))} escapes its group ${String(Math.round(groupBox.top))}..${String(Math.round(groupBox.bottom))}`)
      }
      if (box.top < changesBox.top - 1 || box.bottom > changesBox.bottom + 1) problems.push(`${label}: box escapes the changes section`)
      if (footer !== null && box.bottom > footer.top + 1) problems.push(`${label}: box overlaps the docked footer`)
      if (pane !== null && box.bottom > pane.top + 1) problems.push(`${label}: box overlaps the preview pane`)
    }
    const selected = [...document.querySelectorAll<HTMLElement>('[data-scm-section="changes"] [data-row][data-selected="true"]')]
    if (target === null) {
      if (selected.length > 0) problems.push(`${String(selected.length)} row(s) selected before any click`)
    } else {
      if (selected.length !== 1) problems.push(`${String(selected.length)} selected rows, expected exactly 1`)
      const wanted = selected.filter(row => row.getAttribute('data-row') === target.path
        && row.closest('[data-group]')?.getAttribute('data-group') === target.group)
      if (wanted.length !== 1) problems.push(`${target.group}/${target.path}: ${String(wanted.length)} selected rows, expected exactly 1`)
    }
    if (footer !== null && pane !== null && footer.bottom > pane.top + 2) problems.push('the docked footer overlaps the preview pane')
    return problems
  }, expected)
}

/** Open the Git guide entry and wait for the SCM body (never the control twice:
 *  the expand control is gone once the sidebar is open). */
export async function openGitPage(page: Page): Promise<void> {
  await expect(page.locator('[data-dsh-better-sidebar]')).toBeAttached({ timeout: 90_000 })
  // On a fresh profile the Get started dialog can appear after the welcome card closes.
  await dismissOnboarding(page).catch(() => dismissOnboarding(page))
  await sendFirstMessage(page)
  await page.locator('[data-sidebar-right-expand]').first().click()
  await page.locator('[data-sidebar-right-guide-entry="git"]').click()
  await expect(page.locator('[data-scm-section="changes"]')).toBeVisible({ timeout: 30_000 })
}

/** Select one band's file row and return the reasons the rendered result is wrong. */
async function selectRow(page: Page, target: SelectedRow): Promise<{ widthBefore: number; widthAfter: number }> {
  const row = page.locator(`[data-group="${target.group}"] [data-row="${target.path}"]`)
  await expect(row).toHaveCount(1)
  const before = await row.boundingBox()
  expect(before, `${target.group}/${target.path} has no box before selection`).not.toBeNull()
  await row.locator(`[data-path="${target.path}"]`).click()
  await expect(row).toHaveAttribute('data-selected', 'true')
  const pane = page.locator('[class*="diffPane"]')
  await expect(pane).toBeVisible({ timeout: 30_000 })
  await expect(pane.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled()
  await expect.poll(() => rowGeometryProblems(page, target), { timeout: 10_000 }).toEqual([])
  const after = await row.boundingBox()
  expect(after, `${target.group}/${target.path} has no box after selection`).not.toBeNull()
  return { widthBefore: before?.width ?? 0, widthAfter: after?.width ?? 0 }
}

test('a selected change row stays an in-flow band inside its group', async ({ page }, testInfo) => {
  const { root, status } = buildFixture()
  // The fixture is only a valid probe if every band really has its row.
  expect(status).toContain('UU src/app/main.ts')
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

    // Nothing selected yet: every row is already an in-flow band in its group.
    await expect(page.locator('[data-group="merge"] [data-row="src/app/main.ts"]')).toBeVisible()
    await expect(page.locator('[data-group="staged"] [data-row="src/app/util.ts"]')).toBeVisible()
    await expect(page.locator('[data-graph-commit]')).toHaveCount(3)
    await expect.poll(() => rowGeometryProblems(page, null), { timeout: 10_000 }).toEqual([])

    // Both bands carry the SAME path: each selection must keep its own row put.
    for (const target of [
      { group: 'unstaged', path: 'src/app/util.ts', shot: 'selected-unstaged.png' },
      { group: 'staged', path: 'src/app/util.ts', shot: 'selected-staged.png' },
      { group: 'merge', path: 'src/app/main.ts', shot: 'selected-conflict.png' },
    ]) {
      const widths = await selectRow(page, target)
      expect(Math.abs(widths.widthAfter - widths.widthBefore), `${target.group}/${target.path} jumped width on selection`).toBeLessThanOrEqual(1)
      await page.screenshot({ path: testInfo.outputPath(target.shot) })
    }

    // A narrower desktop shell (still above the 768px mobile gate) must hold the
    // same invariants: the band is panel-width, not viewport-width.
    await page.setViewportSize({ width: 1024, height: 800 })
    await expect(page.locator('[data-scm-section="changes"]')).toBeVisible()
    await selectRow(page, { group: 'unstaged', path: 'src/app/util.ts' })
    await page.screenshot({ path: testInfo.outputPath('selected-narrow.png') })

    expect(pageErrors).toEqual([])
  } finally {
    await api.dispose()
  }
})

test('remote Git actions keep pull output compact', async ({ page }, testInfo) => {
  const scratch = mkdtempSync(join(tmpdir(), 'sidebar-git-remotes-'))
  const work = join(scratch, 'work')
  const peer = join(scratch, 'peer')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  try {
    git(scratch, 'init', '--bare', '--initial-branch=main', 'remote.git')
    git(scratch, 'clone', 'remote.git', work)
    writeFileSync(join(work, 'README.md'), 'base\n')
    git(work, 'add', '.')
    git(work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base')
    git(work, 'push', '-u', 'origin', 'main')
    git(scratch, 'clone', 'remote.git', peer)
    writeFileSync(join(work, 'README.md'), 'local\n')
    writeFileSync(join(peer, 'README.md'), 'remote\n')
    for (let i = 0; i < 80; i += 1) {
      writeFileSync(join(work, `incoming-${i}.txt`), 'local file\n')
      writeFileSync(join(peer, `incoming-${i}.txt`), 'remote file\n')
    }
    git(peer, 'add', '.')
    git(peer, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'remote changes')
    git(peer, 'push', 'origin', 'main')
    const head = git(work, 'rev-parse', 'HEAD')

    const api = await createHostApi()
    try {
      const { value: { workspace } } = await hostRpc<{ workspace: { workspaceId: string } }>(api, 'workspace.create', { path: work })
      await hostRpc(api, 'session.create', { workspaceId: workspace.workspaceId })
      await gotoPage(page)
      await openGitPage(page)
      const more = page.getByRole('button', { name: 'More Actions', exact: true })
      const footer = page.locator('[data-git-footer]')
      await expect(more).toHaveCSS('opacity', '1')
      await more.click()
      await expect(more).toHaveAttribute('aria-expanded', 'true')
      await page.getByRole('menuitem', { name: 'Fetch remote updates', exact: true }).click()
      await expect(footer.getByRole('status')).toHaveText('Remote updates fetched')
      await expect(footer.getByRole('button', { name: /Sync Changes.*1↓ 0↑/ })).toBeEnabled()
      expect(git(work, 'rev-parse', 'HEAD')).toBe(head)

      await more.click()
      await page.getByRole('menuitem', { name: 'Pull', exact: true }).click()
      await expect(footer.getByRole('alert')).toContainText('Pull would overwrite local changes and untracked files')
      const output = footer.locator('pre')
      await expect(output).toBeHidden()
      await page.screenshot({ path: testInfo.outputPath('pull-blocked.png') })

      // Give the real Git lens the same height budget as a short dock.
      await footer.evaluate(element => { element.parentElement!.style.flex = '0 0 132px' })
      await footer.locator('summary').press('Enter')
      await expect(output).toContainText('incoming-79.txt')
      const notice = footer.locator('[data-kind="error"]')
      await expect.poll(() => notice.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
      await expect.poll(() => footer.evaluate(element => element.previousElementSibling!.clientHeight)).toBeGreaterThanOrEqual(28)
      await expect(footer.getByRole('button', { name: /Sync Changes/ })).toBeVisible()
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('local\n')
      expect(readFileSync(join(work, 'incoming-79.txt'), 'utf8')).toBe('local file\n')
      expect(git(work, 'rev-parse', 'HEAD')).toBe(head)
    } finally {
      await api.dispose()
    }
  } finally {
    removeTree(scratch)
  }
})

test('Git stages one hunk and previews incoming and outgoing commits', async ({ page }, testInfo) => {
  const scratch = mkdtempSync(join(tmpdir(), 'sidebar-git-hunks-'))
  const work = join(scratch, 'work')
  const peer = join(scratch, 'peer')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  const commit = (cwd: string, subject: string): void => {
    git(cwd, 'add', '.')
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', subject)
  }
  try {
    git(scratch, 'init', '--bare', '--initial-branch=main', 'remote.git')
    git(scratch, 'clone', 'remote.git', work)
    git(work, 'config', 'core.autocrlf', 'false')
    const base = Array.from({ length: 22 }, (_, index) => `export const item${index} = ${index}\n`).join('')
    const changed = base.replace('item1 = 1\n', 'item1 = 101\n').replace('item18 = 18\n', 'item18 = 118\n')
    writeFileSync(join(work, 'code.ts'), base)
    commit(work, 'initial tree')
    git(work, 'push', '-u', 'origin', 'main')
    git(scratch, 'clone', 'remote.git', peer)
    writeFileSync(join(peer, 'incoming.ts'), 'export const fromRemote = true\n')
    commit(peer, 'incoming commit')
    git(peer, 'push', 'origin', 'main')
    writeFileSync(join(work, 'outgoing.ts'), 'export const fromLocal = true\n')
    commit(work, 'outgoing commit')
    writeFileSync(join(work, 'code.ts'), changed)
    const headBefore = git(work, 'rev-parse', 'HEAD')

    const api = await createHostApi()
    try {
      const { value: { workspace } } = await hostRpc<{ workspace: { workspaceId: string } }>(api, 'workspace.create', { path: work })
      await hostRpc(api, 'session.create', { workspaceId: workspace.workspaceId })
      await gotoPage(page)
      await openGitPage(page)
      const pane = page.locator('[class*="diffPane"]')
      const unstaged = page.locator('[data-group="unstaged"] [data-path="code.ts"]')
      const staged = page.locator('[data-group="staged"] [data-path="code.ts"]')
      await unstaged.click()
      const stage = pane.getByRole('button', { name: 'Stage this hunk', exact: true })
      await expect(stage).toHaveCount(2)
      await pane.screenshot({ path: testInfo.outputPath('stage-hunks.png') })
      await stage.nth(1).click()
      await expect(staged).toBeVisible()
      const indexPatch = git(work, 'diff', '--cached', '--', 'code.ts')
      expect(indexPatch).toContain('+export const item18 = 118')
      expect(indexPatch).not.toContain('+export const item1 = 101')
      expect(readFileSync(join(work, 'code.ts'), 'utf8')).toBe(changed)

      await staged.click()
      const unstage = pane.getByRole('button', { name: 'Unstage this hunk', exact: true })
      await expect(unstage).toHaveCount(1)
      await unstage.click()
      await expect(staged).toHaveCount(0)
      expect(git(work, 'diff', '--cached', '--', 'code.ts')).toBe('')
      expect(readFileSync(join(work, 'code.ts'), 'utf8')).toBe(changed)

      await page.getByRole('button', { name: 'More Actions', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Fetch remote updates', exact: true }).click()
      await expect(page.locator('[data-git-footer]').getByRole('status')).toHaveText('Remote updates fetched')
      const graph = page.locator('[data-git-graph]')
      const incoming = graph.getByRole('button', { name: /^Incoming\b/ })
      const outgoing = graph.getByRole('button', { name: /^Outgoing\b/ })
      await incoming.click()
      await expect(incoming).toHaveAttribute('aria-pressed', 'true')
      await expect(graph.getByText('incoming commit', { exact: true })).toBeVisible()
      await expect(graph.getByText('outgoing commit', { exact: true })).toHaveCount(0)
      await pane.getByRole('tab', { name: 'Content', exact: true }).click()
      await graph.getByText('incoming commit', { exact: true }).click()
      await expect(pane.getByText('incoming.ts', { exact: true }).first()).toBeVisible()

      await outgoing.click()
      await expect(outgoing).toHaveAttribute('aria-pressed', 'true')
      await expect(graph.getByText('outgoing commit', { exact: true })).toBeVisible()
      await expect(graph.getByText('incoming commit', { exact: true })).toHaveCount(0)
      await graph.getByText('outgoing commit', { exact: true }).click()
      await expect(pane.getByText('outgoing.ts', { exact: true }).first()).toBeVisible()
      await graph.screenshot({ path: testInfo.outputPath('upstream-preview.png') })
      expect(git(work, 'rev-parse', 'HEAD')).toBe(headBefore)
      expect(git(work, 'rev-parse', 'origin/main')).toBe(git(peer, 'rev-parse', 'HEAD'))
    } finally {
      await api.dispose()
    }
  } finally {
    removeTree(scratch)
  }
})
