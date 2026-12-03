import { expect, type Page } from '@playwright/test'
import { dismissOnboarding, sendFirstMessage } from './host'

/** Enter a real Git page on the isolated DSH profile. This helper is not a
 * Playwright spec, so other specs may share the startup/navigation contract. */
export async function openGitPage(page: Page): Promise<void> {
  await expect(page.locator('[data-dsh-better-sidebar]')).toBeAttached({ timeout: 90_000 })
  await dismissOnboarding(page).catch(() => dismissOnboarding(page))
  await sendFirstMessage(page)
  await page.locator('[data-sidebar-right-expand]').first().click()
  await page.locator('[data-sidebar-right-guide-entry="git"]').click()
  await expect(page.locator('[data-scm-section="changes"]')).toBeVisible({ timeout: 30_000 })
}
