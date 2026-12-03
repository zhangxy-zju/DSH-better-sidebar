import { expect, type Locator, type Page } from '@playwright/test'
import { dismissOnboarding, sendFirstMessage } from './host'

type GitSession = { workspaceId: string; sessionId: string }

/** Open Git through the host's right sidebar. Blank sessions expose the expand button. */
export async function openGitPage(page: Page, session?: GitSession): Promise<Locator> {
  await expect(page.locator('[data-dsh-better-sidebar]')).toBeAttached({ timeout: 90_000 })
  await dismissOnboarding(page).catch(() => dismissOnboarding(page))
  if (session === undefined) {
    await sendFirstMessage(page)
  } else {
    // The host hides inactive blank rows. The workspace action reopens its seeded blank.
    const workspaceRow = page.locator(`[data-row-key="workspace:${session.workspaceId}"]`)
    await workspaceRow.hover({ timeout: 30_000 })
    await workspaceRow.getByRole('button', { name: /^(New session in .+|在“.+”中新建会话)$/ }).click()
    const sessionRow = page.locator(`[data-row-key="session:${session.sessionId}"]`)
    await expect(sessionRow).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })
  }

  await page.locator('[data-sidebar-right-expand]:visible').first().click({ timeout: 30_000 })
  const panel = page.locator(session === undefined
    ? '[data-sidebar-right-panel]:visible'
    : `[data-sidebar-right-panel][data-sidebar-right-session="${session.sessionId}"]`)
  await panel.locator('[data-sidebar-right-guide-entry="git"]').getByRole('button').click({ timeout: 30_000 })
  await expect(panel.locator('[data-scm-section="changes"]')).toBeVisible({ timeout: 30_000 })
  return panel
}
