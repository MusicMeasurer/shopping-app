import { pendingVisibility, selectListCard } from './sync-visibility-fixture'
import { UI_TIMEOUT, LOCAL_SAVE_TIMEOUT, AUTH_TIMEOUT, SERVER_WRITE_TIMEOUT, INITIAL_SYNC_TIMEOUT } from './test-timeouts'
import { waitForAuthChoice, expectCloudProfile, expectLocalProfile } from './auth-test-phases'
import { test, expect, type Page } from '@playwright/test'

// Real browser + real Auth A/B against the pinned disposable Supabase lab.
// Integration runs create private disposable lists for each test account.
const credentials = [
  ['E3_USER_A_EMAIL', 'E3_USER_A_PASSWORD'],
  ['E3_USER_B_EMAIL', 'E3_USER_B_PASSWORD'],
] as const

async function signIn(page: Page, which: 0 | 1) {
  const [emailKey, passwordKey] = credentials[which]
  const email = process.env[emailKey]
  const password = process.env[passwordKey]
  if (!email || !password) throw new Error('Missing existing disposable A/B credentials')
  const openAccount = page.getByRole('button', { name: 'Войти в аккаунт' })
  await openAccount.click()
  const emailField = page.getByLabel('Email', { exact: true })
  if (!await emailField.isVisible() && await page.locator('.account-full-email').textContent() !== email) {
    await page.getByRole('group', { name: 'Локальные профили' }).getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
    await openAccount.click()
    await expect(emailField).toBeVisible()
  }
  if (await emailField.isVisible()) await emailField.fill(email)
  else await expect(page.locator('.account-full-email')).toHaveText(email)
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  // Explicitly retain independent guest data in this regression.
  await waitForAuthChoice(page)
  await expect(page.getByRole('button', { name: 'Не синхронизировать', exact: true }).or(page.getByRole('button', { name: 'Открыть аккаунт' }))).toBeVisible({ timeout: UI_TIMEOUT })
  if (await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).isVisible()) await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expectCloudProfile(page)
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Открыть аккаунт' }).click()
  await page.getByRole('button', { name: 'Выйти' }).click()
  await expectLocalProfile(page)
}

async function add(page: Page, name: string) {
  const input = page.getByLabel('Что нужно купить?', { exact: false })
  await input.fill(name)
  if (process.env.GITHUB_REF_NAME === 'feature/e4-accepted-reintegration' &&
      await input.evaluate(element => element.tagName === 'INPUT')) await input.press('Enter')
  else await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name })).toBeVisible({ timeout: LOCAL_SAVE_TIMEOUT })
}

test('real A → B → A isolates local purchases and preserves original guest across reload and offline restart', async ({ page, context }) => {
  test.setTimeout(180000)
  await pendingVisibility(context,true)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co' ||
      !process.env.VITE_SUPABASE_PUBLISHABLE_KEY?.startsWith('sb_publishable_')) {
    throw new Error('Only pinned disposable lab with publishable key is allowed')
  }
  const integrated = process.env.GITHUB_REF_NAME === 'feature/e4-accepted-reintegration'
  const guestList = integrated ? 'GUEST_LIST_' + crypto.randomUUID() : 'E4 TEST LIST'
  const listA = 'A_LIST_' + crypto.randomUUID()
  const listB = 'B_LIST_' + crypto.randomUUID()
  async function selectAccountList(name: string, create = false) {
    if (!integrated) return
    if (create) {
      await page.getByRole('button', { name: 'Новый список', exact: true }).click()
      await page.getByRole('textbox', { name: 'Название списка', exact: true }).fill(name)
      await page.getByRole('button', { name: 'Создать', exact: true }).click()
    }
    await selectListCard(page,name)
  }

  async function openCloudArchive() {
    const archive = page.getByRole('region', { name: 'Облачный архив' })
    await archive.getByRole('button', { name: 'Показать завершённые покупки' }).click()
    return archive.getByRole('status').filter({ has: page.locator('ul, p') })
  }

  async function waitForCloudWrites() {
    await expect.poll(() => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('shopping-app')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        return await new Promise<number>((resolve, reject) => {
          const request = db.transaction('accountOperations').objectStore('accountOperations').count()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      } finally {
        db.close()
      }
    }), { timeout: SERVER_WRITE_TIMEOUT }).toBe(0)
  }

  async function removeAccountList(name: string) {
    if (!integrated) return
    await waitForCloudWrites()
    const localListId = await page.locator('.list-tile').filter({has:page.getByRole('button',{name,exact:true})}).getAttribute('data-list-id')
    expect(localListId).toBeTruthy()
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await page.getByRole('menuitem', { name: /Удалить список/ }).click()
    await page.getByRole('dialog', { name: 'Удалить список?' })
      .getByRole('button', { name: 'Удалить', exact: true }).click()
    // ON preserves pending cards. Also prove that no durable request/intent
    // is left before switching accounts; disappearance alone is not a receipt.
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0, { timeout: SERVER_WRITE_TIMEOUT })
    await expect.poll(()=>page.evaluate(async id=>new Promise<number>((resolve,reject)=>{
      const open=indexedDB.open('shopping-app'); open.onerror=()=>reject(open.error)
      open.onsuccess=()=>{ const db=open.result;const tx=db.transaction(['accountCompletionRequests','accountCompletions'],'readonly');const requests=tx.objectStore('accountCompletionRequests').getAll();const intents=tx.objectStore('accountCompletions').getAll();tx.oncomplete=()=>{const count=requests.result.filter(row=>row.localListId===id).length+intents.result.filter(row=>row.intent.localListId===id).length;db.close();resolve(count)};tx.onabort=()=>{db.close();reject(tx.error)} }
    }),localListId),{timeout:SERVER_WRITE_TIMEOUT}).toBe(0)
  }

  const archivedGuest = 'GUEST_ARCHIVE_' + crypto.randomUUID()
  const guest = 'GUEST_LIFECYCLE_' + crypto.randomUUID()
  const itemA = 'A_LIFECYCLE_' + crypto.randomUUID()
  const itemB = 'B_LIFECYCLE_' + crypto.randomUUID()
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Настройки' }).click()
  await expect(page.getByRole('dialog', { name: 'Настройки приложения' })).toBeVisible()
  await page.getByLabel('Стандартный (горизонтальная лента)').check()
  await page.getByLabel('Стандартный', { exact: true }).check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await expect(page.locator('main.shopping-e4')).toHaveClass(/content-standard/)
  await page.reload()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await expect(page.locator('main.shopping-e4')).toHaveClass(/content-standard/)
  await page.getByRole('button', { name: 'Новый список' }).click()
  const newListDialog = page.getByRole('dialog', { name: integrated ? 'Создать список' : 'Новый список' })
  await expect(newListDialog).toBeVisible()
  await newListDialog.getByLabel('Название списка', { exact: true }).fill(guestList)
  await newListDialog.getByLabel('Тип списка', { exact: true }).selectOption('permanent')
  if (integrated) await newListDialog.getByRole('button', { name: 'Инструменты', exact: true }).click()
  await newListDialog.getByRole('button', { name: 'Создать', exact: true }).click()
  await expect(page.getByRole('button', { name: guestList, exact: true })).toBeVisible()
  await page.getByRole('button', { name: integrated ? guestList : 'Продукты', exact: true }).click()
  if (integrated) {
    await add(page, archivedGuest)
    await page.getByRole('checkbox', { name: archivedGuest, exact: true }).click()
    await expect(page.getByRole('checkbox', { name: archivedGuest, exact: true })).toBeChecked()
    await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
    await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
    await page.getByRole('button', { name: 'Завершить: отмеченные' }).click()
    await expect(page.getByRole('checkbox', { name: archivedGuest, exact: true })).toHaveCount(0)
  }
  await add(page, guest)
  if (integrated) await expect(page.getByRole('button', { name: 'Войти в аккаунт' })).toHaveAttribute('aria-expanded', 'false')
  await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
  await expect(page.getByRole('dialog', { name: 'Вход в аккаунт' })).toBeVisible()
  await page.getByRole('button', { name: 'Закрыть окно аккаунта' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: guest })).toBeVisible()
  await signIn(page, 0)
  if (integrated) await expect(page.getByRole('button', { name: 'Открыть аккаунт' })).toHaveAttribute('data-profile-mode', 'cloud')
  await expect(page.locator(integrated ? '.profile-button-name' : '.account-header-email')).toHaveText(process.env.E3_USER_A_EMAIL!)
  await page.getByRole('button', { name: 'Открыть аккаунт' }).click()
  await expect(page.getByRole('dialog', { name: 'Мой аккаунт' })).toBeVisible()
  await expect(page.locator('.account-full-email')).toHaveText(process.env.E3_USER_A_EMAIL!)
  await page.getByRole('button', { name: 'Закрыть окно аккаунта' }).click()
  await expect(page.getByRole('checkbox', { name: guest })).toHaveCount(0)
  if (integrated) await expect(page.getByRole('button', { name: guestList, exact: true })).toHaveCount(0)
  await selectAccountList(listA, true)
  await add(page, itemA)
  if (integrated) {
    // Deletion is tested on a fully synced profile. Local visibility alone
    // does not prove that the cloud receipt has been committed to IndexedDB.
    await waitForCloudWrites()
    const activeCard = page.getByRole('button', { name: listA, exact: true })
    const product = page.getByRole('checkbox', { name: itemA })
    // A resume event with temporary connectivity loss keeps the selected screen.
    await context.setOffline(true)
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(activeCard).toHaveAttribute('aria-pressed', 'true')
    await expect(product).toBeVisible()
    await context.setOffline(false)
    // A cold restart can verify again, then restore the same selected list.
    await page.reload()
    await expect(activeCard).toHaveAttribute('aria-pressed', 'true', { timeout: INITIAL_SYNC_TIMEOUT })
    await expect(product).toBeVisible()

    await page.getByRole('button', { name: 'Открыть аккаунт' }).click()
    await context.setOffline(true)
    await page.getByRole('button', { name: 'Выйти', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Не удалось завершить выход' })).toBeVisible({ timeout: AUTH_TIMEOUT })
    await expect(page.getByRole('button', { name: 'Повторить выход' })).toBeEnabled({ timeout: UI_TIMEOUT })
    await expect(product).toHaveCount(0)
    await context.setOffline(false)
    await page.reload()
    await expect(page.getByText('Предыдущий выход не завершён.', { exact: false })).toBeVisible()
    await page.getByRole('button', { name: 'Повторить выход' }).click()
    await expectLocalProfile(page)
    await page.reload()
    await expectLocalProfile(page)
  } else {
    await signOut(page)
  }
  if (integrated) {
    await selectAccountList(listA)
    const listStatus = page.locator('.list-heading-status')
    await expect(listStatus.getByRole('img', { name: /синхронизация приостановлена/ })).toBeVisible()
    await expect(listStatus.getByText('Войдите для синхронизации')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: itemA })).toBeVisible()
    await page.getByRole('button', { name: /^Архив,/ }).click()
    const cachedArchive = page.getByRole('region', { name: 'Архив покупок' })
    await expect(cachedArchive.getByText(archivedGuest, { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Основные списки' }).click()
    await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
    page.once('dialog', dialog => void dialog.accept())
    await page.getByRole('button', { name: `Удалить локальный профиль «${process.env.E3_USER_A_EMAIL}»`, exact: true }).click()
    await expect(page.locator('.profile-button-name')).toHaveText('Мои покупки')
    await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
    await expect(page.locator('.profile-option > button:first-child')).toHaveCount(0)
    await page.getByRole('button', { name: 'Закрыть окно аккаунта' }).click()
    await expect(page.getByRole('button', { name: listA, exact: true })).toHaveCount(0)
  }
  await selectAccountList(guestList)
  await expect(page.getByRole('checkbox', { name: guest })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: itemA })).toHaveCount(0)
  await signIn(page, 1)
  await expect(page.getByRole('checkbox', { name: itemA })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: guest })).toHaveCount(0)
  if (integrated) {
    await expect(page.getByRole('button', { name: listA, exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: guestList, exact: true })).toHaveCount(0)
    const archive = await openCloudArchive()
    await expect(archive).toBeVisible()
    await expect(archive.getByText(archivedGuest, { exact: true })).toHaveCount(0)
  }
  await selectAccountList(listB, true)
  await add(page, itemB)
  await page.reload()
  await expectCloudProfile(page)
  await selectAccountList(listB)
  await expect(page.getByRole('checkbox', { name: itemB })).toBeVisible()
  await removeAccountList(listB)
  await signOut(page)
  await signIn(page, 0)
  if (integrated) await expect((await openCloudArchive()).getByText(archivedGuest, { exact: true })).toHaveCount(0)
  await selectAccountList(listA)
  if (integrated) await expect(page.getByRole('button', { name: listB, exact: true })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: itemA })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: itemB })).toHaveCount(0)
  await removeAccountList(listA)
  if (integrated) {
    await expect(page.getByRole('button', { name: guestList, exact: true })).toHaveCount(0)
  }
  await signOut(page)
  if (integrated) {
    // The cached profile must select a surviving card without another server pull.
    // Keep the original menu assertion; log the local evidence if it fails.
    try {
      await expect(page.locator('.list-select[aria-pressed="true"]')).toHaveCount(1)
      await expect(page.getByRole('button', { name: 'Действия со списком', exact: true })).toBeVisible()
    } catch (error) {
      console.log('Signed-out recovery diagnostics', await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('shopping-app')
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        try {
          const states = await new Promise<any[]>((resolve, reject) => {
            const request = db.transaction('accountSyncEvents').objectStore('accountSyncEvents').getAll()
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
          return { cards: document.querySelectorAll('.list-select').length,
            selected: document.querySelectorAll('.list-select[aria-pressed="true"]').length,
            recovery: states.map(state => ({ ready: state.ready, caughtUp: state.evidence?.caughtUp,
              pending: !!state.pending, presented: !!state.presented, knownReason: !!state.pending?.fate?.notice,
              hasContext: !!state.context?.listId })) }
        } finally { db.close() }
      }))
      throw error
    }
    await expect(page.getByRole('button', { name: 'Новый список' })).toBeEnabled()
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: /Удалить список/ })).toBeEnabled()
    await page.getByRole('button', { name: 'Закрыть меню' }).click({ position: { x: 4, y: 4 } })
    await page.getByRole('button', { name: 'Войти в аккаунт' }).click()
    await page.getByRole('group', { name: 'Локальные профили' }).getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Новый список' })).toBeEnabled()
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: /Удалить список/ })).toBeEnabled()
    await page.getByRole('button', { name: 'Закрыть меню' }).click({ position: { x: 4, y: 4 } })
  }
  await selectAccountList(guestList)
  await expect(page.getByRole('checkbox', { name: guest })).toBeVisible()
  // Offline restart is exercised for the local guest workspace. Authenticated
  // offline session restoration is a separate acceptance criterion.
  await context.setOffline(true)
  await page.reload()
  await selectAccountList(guestList)
  await expect(page.getByRole('checkbox', { name: guest })).toBeVisible({ timeout: LOCAL_SAVE_TIMEOUT })
  await context.setOffline(false)
})

test('E4: local workspaces preserve one session, remembered transfer opt-out, and linked account switching', async ({ page }) => {
  test.skip(process.env.GITHUB_REF_NAME !== 'feature/e4-accepted-reintegration', 'Requires the integrated profile menu')
  test.setTimeout(150000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co')
    throw new Error('Only the pinned disposable lab is allowed')
  const [emailA, passwordA] = credentials[0].map(key => process.env[key])
  const [emailB] = credentials[1].map(key => process.env[key])
  if (!emailA || !emailB || !passwordA) throw new Error('Missing disposable account credentials')
  const profile = page.locator('.profile-menu-trigger')
  const localProfiles = page.getByRole('group', { name: 'Локальные профили' })
  const dialog = page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
  const sessionWrites: string[] = []
  page.on('request', request => {
    if (request.method() !== 'POST') return
    const url = new URL(request.url())
    if (url.pathname === '/auth/v1/logout' || url.searchParams.get('grant_type') === 'password')
      sessionWrites.push(url.pathname + url.search)
  })

  await page.goto('/shopping-app/')
  await profile.click()
  await page.getByLabel('Email').fill(emailA)
  await page.getByLabel('Пароль').fill(passwordA)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await dialog.getByLabel('Больше не спрашивать для этого профиля').check()
  await dialog.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByLabel('Стандартный (горизонтальная лента)').check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.list-rail')).toHaveClass(/standard/)

  await profile.click()
  await localProfiles.getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'local')
  await expect(page.locator('nav.list-rail')).toHaveClass(/large/)
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode', 'local')
  await profile.click()
  await expect(page.getByLabel('Не спрашивать о синхронизации этого профиля')).toBeChecked()
  await localProfiles.locator('.profile-option > button:first-child').filter({ hasText: emailA }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await expect(dialog).toHaveCount(0)
  expect(sessionWrites).toHaveLength(1)
  await expect(page.locator('nav.list-rail')).toHaveClass(/standard/)

  await profile.click()
  await localProfiles.getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
  await profile.click()
  const skipTransfer = page.getByLabel('Не спрашивать о синхронизации этого профиля')
  await skipTransfer.uncheck()
  await expect(skipTransfer).toBeEnabled()
  await expect(skipTransfer).not.toBeChecked()
  await localProfiles.locator('.profile-option > button:first-child').filter({ hasText: emailA }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await expect(dialog).toHaveCount(0)
  expect(sessionWrites).toHaveLength(1)
  await signOut(page)
  await signIn(page, 1)
  await expect(profile).toContainText(emailB)

  await profile.click()
  await localProfiles.locator('.profile-option > button:first-child').filter({ hasText: emailA }).click()
  await expect(page.locator('.account-full-email')).toHaveText(emailA)
  await expect(page.getByLabel('Email', { exact: true })).toHaveCount(0)
  await page.getByLabel('Пароль').fill(passwordA)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await expect(profile).toContainText(emailA)
  expect(sessionWrites.slice(-2)).toEqual(['/auth/v1/token?grant_type=password', '/auth/v1/logout?scope=local'])
  await signOut(page)
})

test('E4: a list created and completed after sign-out is archived on re-entry', async ({ page }) => {
  test.skip(process.env.GITHUB_REF_NAME !== 'feature/e4-accepted-reintegration', 'Requires the integrated profile menu')
  test.setTimeout(120000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co')
    throw new Error('Only the pinned disposable lab is allowed')
  const name = 'OFFLINE_LIST_' + crypto.randomUUID()
  const item = 'OFFLINE_ITEM_' + crypto.randomUUID()
  await page.goto('/shopping-app/')
  await signIn(page, 1)
  await signOut(page)
  await page.getByRole('button', { name: 'Новый список', exact: true }).click()
  const create = page.getByRole('dialog', { name: 'Создать список' })
  await create.getByLabel('Название списка').fill(name)
  await create.getByLabel('Тип списка').selectOption('oneoff')
  await create.getByRole('button', { name: 'Создать', exact: true }).click()
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  await add(page, item)
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
  const archive = page.getByRole('region', { name: 'Архив покупок' })
  const pending = archive.getByText('Ожидает синхронизации', { exact: true })
  await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(pending).toBeVisible()
  await expect(archive.getByText(item, { exact: true })).toHaveCount(1)
  await page.reload()
  await expect(pending).toBeVisible()
  await signIn(page, 1)
  await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0, { timeout: SERVER_WRITE_TIMEOUT })
  await expect(archive.getByText(item, { exact: true })).toHaveCount(1, { timeout: INITIAL_SYNC_TIMEOUT })
  await expect(pending).toHaveCount(0)
})

test('E4: signed-out cloud copy merges locally across restart and confirms once after re-entry', async ({ page }) => {
  test.skip(process.env.GITHUB_REF_NAME !== 'feature/e4-accepted-reintegration', 'Requires the integrated profile menu')
  test.setTimeout(150000)
  if (process.env.VITE_SUPABASE_URL !== 'https://gmrqeubhotjpmtwokfeq.supabase.co')
    throw new Error('Only the pinned disposable lab is allowed')
  const source = 'MERGE_SOURCE_' + crypto.randomUUID()
  const target = 'MERGE_TARGET_' + crypto.randomUUID()
  const first = 'SOURCE_ITEM_' + crypto.randomUUID()
  const second = 'TARGET_ITEM_' + crypto.randomUUID()
  const card = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto('/shopping-app/')
  await signIn(page, 1)
  for (const [name, item] of [[source, first], [target, second]]) {
    await page.getByRole('button', { name: 'Новый список', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'Создать список' })
    await create.getByLabel('Название списка').fill(name)
    await create.getByRole('button', { name: 'Создать', exact: true }).click()
    await card(name).click()
    await add(page, item)
    await expect(page.locator('.profile-menu-trigger')).toContainText('Синхронизировано', { timeout: SERVER_WRITE_TIMEOUT })
  }
  await signOut(page)
  await card(source).click()
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Объединить со списком' }).click()
  const dialog = page.getByRole('dialog', { name: 'Объединить списки' })
  await dialog.getByRole('button', { name: target, exact: true }).click()
  await dialog.getByRole('button', { name: 'Объединить', exact: true }).click()
  await expect(card(source)).toHaveCount(0)
  await expect(page.getByText('Объединение будет отправлено при синхронизации аккаунта.')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: first, exact: true })).toBeVisible()
  await page.reload()
  await card(target).locator('.list-name').click()
  await expect(page.getByRole('checkbox', { name: first, exact: true })).toBeVisible()
  await signIn(page, 1)
  await expect(card(source)).toHaveCount(0, { timeout: SERVER_WRITE_TIMEOUT })
  await card(target).locator('.list-name').click()
  for (const item of [first, second])
    await expect(page.getByRole('checkbox', { name: item, exact: true })).toHaveCount(1)
  await page.reload()
  await card(target).locator('.list-name').click()
  for (const item of [first, second])
    await expect(page.getByRole('checkbox', { name: item, exact: true })).toHaveCount(1)
})
