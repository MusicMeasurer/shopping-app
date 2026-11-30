import { expect, type Page } from '@playwright/test'
import { SERVER_WRITE_TIMEOUT } from './test-timeouts'

export async function createDefaultList(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Списки покупок' })
  const add = rail.getByRole('button', { name: 'Новый список', exact: true })
  await expect(add).toBeEnabled()
  const previous = await rail.locator('.list-tile').evaluateAll(rows => rows.map(row => row.getAttribute('data-list-id')))
  await add.click()
  const selected = rail.locator('.list-select[aria-pressed="true"]')
  await expect.poll(async () => {
    const id = await selected.locator('..').getAttribute('data-list-id', { timeout: 1000 }).catch(() => null)
    return !!id && !previous.includes(id)
  }, { timeout: SERVER_WRITE_TIMEOUT }).toBe(true)
  await expect(page.getByRole('dialog', { name: 'Создать список' })).toHaveCount(0)
  const name = await selected.getAttribute('title')
  expect(name).toMatch(/^Список(?: \(\d+\))?$/)
  await expect(page.getByRole('heading', { name: name!, exact: true })).toBeVisible()
  await expect(page.locator('.section-heading').getByRole('img', { name: 'Постоянный список' })).toBeVisible()
  await expect.poll(() => selected.evaluate(button => {
    const card = button.getBoundingClientRect()
    const viewport = button.closest('nav')!.getBoundingClientRect()
    return card.left >= viewport.left - 1 && card.right <= viewport.right + 1
  })).toBe(true)
  return name!
}

export async function createNamedList(page: Page, name: string, kind: 'permanent' | 'oneoff' = 'permanent', symbol?: string) {
  await createDefaultList(page)
  await page.getByRole('button', { name: 'Переименовать список', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать список' })
  await rename.getByLabel('Название списка', { exact: true }).fill(name)
  if (symbol) await rename.getByRole('button', { name: symbol, exact: true }).click()
  await rename.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(rename).toHaveCount(0, { timeout: SERVER_WRITE_TIMEOUT })
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Списки покупок' }).getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
  if (kind === 'oneoff') {
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'Разовый', exact: true }).click()
    await expect(page.locator('.section-heading').getByRole('img', { name: 'Разовый список' })).toBeVisible({ timeout: SERVER_WRITE_TIMEOUT })
  }
}
