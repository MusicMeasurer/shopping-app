import type { BrowserContext, Page } from '@playwright/test'

/** Test-only preference, installed before app startup; reloads preserve UI changes. */
export async function pendingVisibility(context: BrowserContext, show: boolean) {
  await context.addInitScript(value => {
    if (location.origin !== 'http://127.0.0.1:4173') return
    const key = 'shopping-show-pending-elements'
    if (localStorage.getItem(key) === null) localStorage.setItem(key, String(value))
  }, show)
}

/** Select the card, not the independently actionable indicator at its centre. */
export function listCard(page: Page, name: string) {
  return page.getByRole('navigation', { name: 'Списки покупок' }).getByRole('button', { name, exact: true })
}
export async function selectListCard(page: Page, name: string) {
  await listCard(page, name).locator('.list-name').click()
}
