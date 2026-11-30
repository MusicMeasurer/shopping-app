import { createNamedList } from './quick-create-list'
import { UI_TIMEOUT, LOCAL_SAVE_TIMEOUT, AUTH_TIMEOUT, SERVER_WRITE_TIMEOUT, INITIAL_SYNC_TIMEOUT } from './test-timeouts'
import { waitForAuthChoice, expectCloudProfile, expectLocalProfile } from './auth-test-phases'
import { test, expect, type Page } from '@playwright/test'

// Keep RPC fault injection observable; PWA offline/restart is covered separately.
// Requests forwarded by a service worker bypass page.route.
test.use({ actionTimeout: UI_TIMEOUT, serviceWorkers: 'block' })

const email = process.env.E3_USER_A_EMAIL!
const password = process.env.E3_USER_A_PASSWORD!
async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('button', { name: 'Настройка профиля', exact: true }).click()
}
async function closeSettings(page: Page) { await page.getByRole('button', { name: 'Закрыть окно аккаунта' }).click() }
async function login(page: Page) {
  await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await waitForAuthChoice(page)
}
async function logout(page: Page) {
  await page.getByRole('button', { name: 'Открыть аккаунт' }).click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  await expectLocalProfile(page)
}
async function createList(page: Page, name: string) {
  await createNamedList(page, name)
  await page.getByRole('button', { name, exact: true }).click()
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
}
async function add(page: Page, name: string) {
  const input = page.getByLabel('Что нужно купить?', { exact: false })
  await input.fill(name)
  await expect(input).toHaveValue(name)
  const addButton = page.getByRole('button', { name: 'Добавить товар' })
  await expect(addButton).toBeEnabled({ timeout: UI_TIMEOUT })
  await addButton.click()
  await expect(page.getByRole('checkbox', { name, exact: true })).toBeVisible()
}
for (const mode of ['separate', 'merge'] as const) test(`explicit profile ${mode}: consent, collision, interrupted receipt, archive and source removal`, async ({ page }) => {
  test.setTimeout(180000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co' || !email || !password) throw new Error('Disposable lab only')
  const name = 'TRANSFER_' + crypto.randomUUID()
  const guestName = 'Личные_' + crypto.randomUUID()
  const localItem = 'Локальное молоко_' + crypto.randomUUID()
  const cloudItem = 'Облачный хлеб_' + crypto.randomUUID()
  const archivedItem = 'Архив_' + crypto.randomUUID()
  console.log('[transfer]', mode, 'rename independent profile')
  await page.goto('/shopping-app/')
  await openSettings(page)
  await page.getByRole('button', { name: 'Изменить имя профиля' }).click()
  const rename = page.getByRole('dialog', { name: 'Имя локального профиля', exact: true })
  await rename.getByLabel('Имя профиля', { exact: true }).fill(guestName)
  await rename.getByRole('button', { name: 'Сохранить имя' }).click()
  await expect(page.locator('.profile-menu-heading h2')).toHaveText(guestName)
  await closeSettings(page)
  await page.reload()
  await openSettings(page)
  await expect(page.locator('.profile-menu-heading h2')).toHaveText(guestName)
  await closeSettings(page)
  console.log('[transfer]', mode, 'decline first transfer')
  await login(page)
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expectCloudProfile(page)
  console.log('[transfer]', mode, 'prepare cloud collision')
  await createList(page, name)
  await add(page, cloudItem)
  // Wait for actual receipt, not just optimistic UI.
  await expect.poll(async () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>(resolve => { const r = indexedDB.open('shopping-app'); r.onsuccess = () => resolve(r.result) })
    const count = await new Promise<number>(resolve => { const r = db.transaction('accountOperations').objectStore('accountOperations').count(); r.onsuccess = () => resolve(r.result) })
    db.close(); return count
  }), { timeout: SERVER_WRITE_TIMEOUT }).toBe(0)
  if (mode === 'separate') await createList(page, name + ' (2)')
  console.log('[transfer]', mode, 'inspect local login name')
  await logout(page)
  await openSettings(page)
  await expect(page.locator('.profile-menu-heading h2')).toHaveText(email)
  await expect(page.getByRole('button', { name: 'Изменить имя профиля' })).toHaveCount(0)
  await page.getByRole('group', { name: 'Локальные профили' }).getByRole('button', { name: 'Локальный профиль ' + guestName, exact: true }).click()
  // Switching profiles closes the panel and opens the corresponding workspace.
  await expect(page.getByRole('button', { name: 'Новый список', exact: true })).toBeEnabled()
  console.log('[transfer]', mode, 'prepare guest archive and items')
  await createList(page, name)
  await add(page, archivedItem)
  await page.getByRole('checkbox', { name: archivedItem, exact: true }).click()
  await expect(page.getByRole('checkbox', { name: archivedItem, exact: true })).toBeChecked()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: отмеченные', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: archivedItem, exact: true })).toHaveCount(0)
  await add(page, localItem)
  let interrupted = false
  await page.route('**/rest/v1/rpc/import_e4_profile_merge', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return }
    if (!interrupted) { const response = await route.fetch(); console.log('[transfer rpc]', mode, response.status()); expect(response.ok()).toBe(true); interrupted = true; await route.abort('failed') }
    else await route.continue()
  })
  console.log('[transfer]', mode, 'consent and collision choice')
  await login(page)
  const consent = page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
  await expect(consent).toContainText('исходный локальный профиль удалён после успешного переноса')
  await consent.getByRole('button', { name: 'Синхронизировать профиль', exact: true }).click()
  const collision = page.getByRole('dialog', { name: 'Совпадают названия списков', exact: true })
  await expect(collision).toContainText(name)
  await expect.poll(() => collision.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await collision.getByRole('button', { name: mode === 'merge' ? 'Объединить товары' : 'Создать отдельные списки с постфиксом (2)', exact: true }).click()
  try {
    await expect(page.getByText('Перенос локального профиля не завершён.', { exact: false })).toBeVisible({ timeout: SERVER_WRITE_TIMEOUT })
  } catch (error) {
    console.log('[transfer state]', mode, { interrupted,
      alerts: await page.getByRole('alert').allTextContents(),
      statuses: (await page.getByRole('status').allTextContents()).map(text => text.slice(0, 500)),
      dialogs: (await page.getByRole('dialog').allTextContents()).map(text => text.slice(0, 500)) })
    throw error
  }
  console.log('[transfer]', mode, 'resume committed import after dropped response')
  await page.reload()
  await expectCloudProfile(page)
  await expect(page.getByRole('dialog', { name: 'Синхронизация локального профиля' })).toHaveCount(0)
  const resultName = mode === 'merge' ? name : name + ' (3)'
  await expect(page.getByRole('button', { name: resultName, exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: resultName, exact: true }).click()
  await expect(page.getByRole('checkbox', { name: localItem, exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: cloudItem, exact: true })).toHaveCount(mode === 'merge' ? 1 : 0)
  await logout(page)
  await openSettings(page)
  await expect(page.locator('.profile-option > button:first-child')).toHaveCount(0)
  await expect(page.locator('.profile-menu-heading h2')).toHaveText(email)
  await closeSettings(page)
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(page.getByRole('region', { name: 'Архив покупок' }).getByText(archivedItem, { exact: false })).toBeVisible()
  expect(interrupted).toBe(true)
})

test('keeps a deleted local profile archive offline and imports it into the selected cloud account', async ({ page }) => {
  test.setTimeout(120000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co' || !email || !password) throw new Error('Disposable lab only')
  const list = 'ARCHIVE_ONLY_' + crypto.randomUUID()
  const item = 'Покупка_' + crypto.randomUUID()
  await page.goto('/shopping-app/')
  await login(page)
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expectCloudProfile(page)
  await logout(page)
  await openSettings(page)
  await page.getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
  await createList(page, list)
  await add(page, item)
  await page.getByRole('checkbox', { name: item, exact: true }).click()
  await expect(page.getByRole('checkbox', { name: item, exact: true })).toBeChecked()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: отмеченные', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: item, exact: true })).toHaveCount(0)

  await openSettings(page)
  await page.getByRole('button', { name: 'Удалить локальный профиль «Мои покупки»', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Удаление профиля' })
  await expect(dialog.getByRole('checkbox', { name: 'Удалить архив', exact: true })).toBeChecked()
  await dialog.getByRole('checkbox', { name: 'Сохранить архив', exact: true }).check()
  await expect(dialog.getByLabel('Куда перенести архив покупок').locator('option:checked')).toHaveText(email + ' (локальная копия облака)')
  await dialog.getByRole('button', { name: 'Удалить профиль', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  const archive = page.getByRole('button', { name: /^Архив,/ })
  const purchases = page.getByRole('region', { name: 'Архив покупок' })
  await archive.click()
  await expect(purchases.getByText(item, { exact: false })).toHaveCount(1)
  await expect(purchases.getByText('Ожидает синхронизации')).toBeVisible()

  await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expectCloudProfile(page)
  await archive.click()
  await expect(purchases.getByText(item, { exact: false })).toHaveCount(1, { timeout: INITIAL_SYNC_TIMEOUT })
  await expect(purchases.getByText('Ожидает синхронизации')).toHaveCount(0)
  await page.getByRole('button', { name: 'Основные списки' }).click()
  await expect(page.getByRole('button', { name: list, exact: true })).toHaveCount(0)
})


test('moves an independent profile archive into the open cloud account without signing out', async ({ page }) => {
  test.setTimeout(120000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co' || !email || !password) throw new Error('Disposable lab only')
  const list = 'ACTIVE_CLOUD_ARCHIVE_' + crypto.randomUUID()
  const item = 'История_' + crypto.randomUUID()
  await page.goto('/shopping-app/')
  await createList(page, list)
  await add(page, item)
  const purchased = page.getByRole('checkbox', { name: item, exact: true })
  await purchased.click()
  await expect(purchased).toBeChecked()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: отмеченные', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: item, exact: true })).toHaveCount(0)
  await login(page)
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  const profile = page.locator('.profile-menu-trigger')
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await profile.click()
  await page.getByRole('button', { name: 'Удалить локальный профиль «Мои покупки»', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Удаление профиля' })
  await dialog.getByRole('checkbox', { name: 'Сохранить архив', exact: true }).check()
  await expect(dialog.getByLabel('Куда перенести архив покупок').locator('option:checked')).toHaveText(email + ' (локальная копия облака)')
  await dialog.getByRole('button', { name: 'Удалить профиль', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await expect(profile).toContainText(email)
  if (await page.locator('#profile-menu').isVisible()) await closeSettings(page)
  const archive = page.getByRole('button', { name: /^Архив,/ })
  await archive.click()
  const purchases = page.getByRole('region', { name: 'Архив покупок' })
  await expect(purchases.getByText(item, { exact: false })).toHaveCount(1, { timeout: INITIAL_SYNC_TIMEOUT })
  await expect(purchases.getByText('Ожидает синхронизации')).toHaveCount(0)
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await archive.click()
  await expect(purchases.getByText(item, { exact: false })).toHaveCount(1, { timeout: INITIAL_SYNC_TIMEOUT })
  await page.getByRole('button', { name: 'Основные списки' }).click()
  await expect(page.getByRole('button', { name: list, exact: true })).toHaveCount(0)
})
