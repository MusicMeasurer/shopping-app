import { createNamedList } from './quick-create-list'
import { AUTH_TIMEOUT, UI_TIMEOUT, REMOTE_UPDATE_TIMEOUT, INITIAL_SYNC_TIMEOUT } from './test-timeouts'
import { expect, test, type Page } from '@playwright/test'

const project = 'account-email-test.supabase.co'
const fixturePath = '/__account-email-fixture'
test.use({ serviceWorkers: 'block' })
const email = 'registration@example.test'
const password = 'Test8765'
const emailCode = '012345'
const accountId = '1fc6fe3b-1eab-456c-939f-3e2f0da33528'
const user = { id: accountId, email, aud: 'authenticated', role: 'authenticated',
  app_metadata: {}, user_metadata: {}, created_at: '2026-11-19T00:00:00Z' }
const token = (body: object) => Buffer.from(JSON.stringify(body)).toString('base64url')
const session = { access_token: token({ alg: 'HS256', typ: 'JWT' }) + '.' +
    token({ sub: accountId, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.test',
  refresh_token: 'test-refresh', expires_in: 3600, token_type: 'bearer', user }

async function mockCloud(page: Page, duplicate = false, deletion = { removed: false }, identity = { user, session }) {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = []
  // Route fake Auth calls to a local endpoint before the browser does DNS.
  // WebKit can resolve a cross-origin hostname before Playwright intercepts it.
  await page.addInitScript(({ project, fixturePath }) => {
    const fetchFromBrowser = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
      if (url.hostname !== project) return fetchFromBrowser(input, init)
      const localUrl = window.location.origin + fixturePath + url.pathname + url.search
      return fetchFromBrowser(input instanceof Request ? new Request(localUrl, input) : localUrl, init)
    }
  }, { project, fixturePath })
  await page.route(`**${fixturePath}/**`, async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice(fixturePath.length)
    const method = request.method()
    const body = request.postDataJSON() ?? {}
    calls.push({ method, path, body })
    const respond = (json: object, status = 200) => route.fulfill({
      status, json, headers: { 'x-supabase-api-version': '2024-01-01' },
    })
    if (path === '/functions/v1/private-registration') {
      await respond({ result: body.action === 'request' ? 'accepted'
        : body.code === emailCode && !duplicate ? 'created' : 'invalid' })
    } else if (path === '/auth/v1/verify') {
      await (body.token === emailCode ? respond(session) : respond({ code: 'otp_expired', msg: 'Invalid code' }, 403))
    } else if (path === '/auth/v1/token') {
      if (body.password === 'invalid-password') {
        await respond({ code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400)
      } else if (body.password === 'simulate-network-error') {
        await route.abort('failed')
      } else {
        await respond(identity.session)
      }
    } else if (path === '/auth/v1/user') {
      await respond(identity.user)
    } else if (path === '/auth/v1/recover' || path === '/auth/v1/resend' || path === '/auth/v1/logout') {
      await respond({})
    } else if (path === '/rest/v1/rpc/account_deletion_installation_status') {
      await route.fulfill({ json: deletion.removed && body.p_account === accountId ? 'deleted' : 'active' })
    } else if (path === '/rest/v1/rpc/register_account_deletion_installation' || path === '/rest/v1/rpc/acknowledge_account_deletion_installation') {
      await route.fulfill({ json: true })
    } else if (path === '/rest/v1/rpc/request_account_deletion') {
      await respond({ status: 'requested', id: 'deletion-challenge', expiresAt: '2026-11-23T02:00:00Z' })
    } else if (path === '/rest/v1/rpc/confirm_account_deletion') {
      if (body.p_code !== emailCode) await route.fulfill({ json: 'invalid' })
      else {
        deletion.removed = true
        await route.abort('failed')
      }
    } else if (path === '/rest/v1/rpc/snapshot_e4_account_changes') {
      await respond({ code: 'PGRST202', message: 'Function not found' }, 404)
    } else if (path.startsWith('/rest/v1/')) {
      await respond([])
    } else {
      await respond({}, 404)
    }
  })
  return calls
}

test('confirms a new email code, then the first explicit sign-in keeps the local profile on refusal', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Локальный чай')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Локальный чай' })).toBeVisible()
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByRole('button', { name: 'Зарегистрироваться' }).click()
  const registration = page.getByRole('dialog', { name: 'Регистрация аккаунта' })
  await registration.getByLabel('Email').fill(email)
  const tooShort = password.slice(0, 7)
  await registration.getByLabel('Новый пароль').pressSequentially(tooShort)
  await registration.getByLabel('Повторите пароль').fill(tooShort)
  await registration.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(registration.getByText('Не менее 8 символов.')).toBeVisible()
  expect(calls.some(call => call.path === '/functions/v1/private-registration')).toBe(false)
  await registration.getByLabel('Новый пароль').fill(password)
  await registration.getByLabel('Повторите пароль').fill('different password')
  await registration.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(registration.getByRole('alert')).toHaveText('Пароли не совпадают.')
  expect(calls.some(call => call.path === '/functions/v1/private-registration')).toBe(false)
  await registration.getByLabel('Повторите пароль').fill(password)
  await registration.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(registration.getByLabel('Код из письма'),
    'Signup should enter the code screen without an Auth error').toBeVisible()
  const registrationCode = registration.getByLabel('Код из письма')
  const confirmRegistration = registration.getByRole('button', { name: 'Подтвердить код' })
  for (const invalid of ['12345', '01234567', 'a12345']) {
    await registrationCode.fill(invalid)
    await confirmRegistration.click()
    await expect(registration.getByRole('alert')).toHaveText('Введите код из 6 цифр.')
    expect(calls.some(call => call.body.action === 'confirm')).toBe(false)
  }
  await registrationCode.fill('999999')
  await registration.getByRole('button', { name: 'Подтвердить код' }).click()
  await expect(registration.getByRole('alert')).toContainText('Код неверный')
  await registration.getByRole('button', { name: 'Запросить новый код' }).click()
  await expect(registration.getByLabel('Код из письма')).toHaveValue('')
  expect(calls.filter(call => call.body.action === 'request').map(call => call.body)).toEqual([
    { action: 'request', email }, { action: 'request', email },
  ])
  await registration.getByLabel('Код из письма').fill(emailCode)
  await registration.getByRole('button', { name: 'Подтвердить код' }).click()
  const signIn = page.getByRole('dialog', { name: 'Вход в аккаунт' })
  await expect(signIn.getByRole('status')).toContainText('Почта подтверждена')
  await expect(signIn.getByLabel('Пароль')).toHaveValue('')
  expect(calls.some(call => call.path.startsWith('/rest/v1/') || call.path.startsWith('/auth/v1/'))).toBe(false)
  expect(calls.filter(call => call.body.action === 'confirm').at(-1)?.body).toEqual({ action: 'confirm', email, password, code: emailCode })

  await signIn.getByLabel('Пароль').fill(password)
  await signIn.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  const account = page.getByRole('button', { name: /Открыть аккаунт/ })
  await expect(account).toBeVisible()
  await account.click()
  await page.getByRole('group', { name: 'Локальные профили' }).getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: 'Локальный чай' })).toBeVisible()
})

test('duplicate registration stays generic and recovery resets the password without opening the workspace', async ({ page }) => {
  const calls = await mockCloud(page, true)
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByRole('button', { name: 'Зарегистрироваться' }).click()
  const registration = page.getByRole('dialog', { name: 'Регистрация аккаунта' })
  await registration.getByLabel('Email').fill(email)
  await registration.getByLabel('Новый пароль').fill(password)
  await registration.getByLabel('Повторите пароль').fill(password)
  await registration.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(registration.getByLabel('Код из письма')).toBeVisible()
  await expect(registration.getByText('Проверьте почту и введите код подтверждения.')).toBeVisible()
  await expect(registration.getByRole('alert')).toHaveCount(0)
  await registration.getByRole('button', { name: 'Вернуться ко входу' }).click()
  await page.getByRole('button', { name: 'Забыли пароль?' }).click()
  const recovery = page.getByRole('dialog', { name: 'Восстановление доступа' })
  await recovery.getByLabel('Email').fill(email)
  await recovery.getByRole('button', { name: 'Запросить код', exact: true }).click()
  await expect(recovery.getByLabel('Новый пароль')).toHaveCount(0)
  const recoveryCode = recovery.getByLabel('Код из письма')
  const confirmRecovery = recovery.getByRole('button', { name: 'Подтвердить код' })
  await recoveryCode.fill('01234567')
  await confirmRecovery.click()
  await expect(recovery.getByRole('alert')).toHaveText('Введите код из 6 цифр.')
  expect(calls.some(call => call.path === '/auth/v1/verify')).toBe(false)
  await recoveryCode.fill(emailCode)
  await confirmRecovery.click()
  await recovery.getByLabel('Новый пароль').fill(password)
  await recovery.getByLabel('Повторите пароль').fill(password)
  await recovery.getByRole('button', { name: 'Сохранить пароль' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Пароль обновлён' })).toBeVisible()
  expect(calls.find(call => call.path === '/auth/v1/verify')?.body).toMatchObject({ type: 'recovery', token: emailCode })
  expect(calls.find(call => call.path === '/auth/v1/user' && call.method === 'PUT')?.body.password).toBe(password)
  expect(calls.some(call => call.path === '/auth/v1/token' ||
    call.path.startsWith('/rest/v1/'))).toBe(false)
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.includes('auth-token')))).toBe(false)
})

test('shows wrong credentials and connectivity errors in the sign-in form and allows retry', async ({ page }) => {
  await mockCloud(page)
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  const panel = page.getByRole('dialog', { name: 'Вход в аккаунт' })
  const form = panel.locator('form')
  await form.getByLabel('Email').fill(email)
  const submit = form.getByRole('button', { name: 'Войти', exact: true })
  await form.getByLabel('Пароль').fill('invalid-password')
  await submit.click()
  await expect(form.getByRole('alert')).toHaveText('Неверный email или пароль.')
  await form.getByLabel('Пароль').fill('simulate-network-error')
  await submit.click()
  await expect(form.getByRole('alert')).toHaveText('Не удалось подключиться. Проверьте интернет и повторите вход.')
  await form.getByLabel('Пароль').fill(password)
  await submit.click()
  const transfer = page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
  await transfer.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(page.locator('.profile-menu-trigger')).toHaveAttribute('data-profile-mode', 'cloud')
})

test('reopens the signed-in account by its profile row with several empty local profiles', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const menu = page.locator('.profile-menu-trigger')
  const row = (name: string) => page.locator('.profile-option > button:first-child').filter({ hasText: name })
  await menu.click()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  const transfer = page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
  const remember = transfer.getByRole('checkbox', { name: /Больше не спрашивать/ })
  const decline = transfer.getByRole('button', { name: 'Не синхронизировать', exact: true })
  await expect(decline).toBeFocused()
  await expect(decline).toHaveCSS('outline-style', 'none')
  await expect(remember).toHaveCSS('outline-style', 'none')
  await transfer.getByRole('button', { name: 'Синхронизировать профиль', exact: true }).focus()
  await page.keyboard.press('Shift+Tab')
  await expect(remember).toBeFocused()
  await expect(remember).toHaveCSS('outline-style', 'solid')
  await expect(remember).toHaveCSS('outline-color', 'rgb(37, 99, 76)')
  await remember.tap()
  await expect(remember).toHaveCSS('outline-style', 'none')
  await remember.tap()

  await transfer.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(menu).toHaveAttribute('data-profile-mode', 'cloud')
  await menu.click()
  await expect(page.getByRole('button', { name: 'Удалить локальный профиль «Мои покупки»', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: `Удалить локальный профиль «${email}»`, exact: true })).toBeVisible()
  for (let i = 0; i < 2; i++) {
    if (i > 0) await menu.click()
    await page.getByRole('button', { name: 'Добавить профиль', exact: true }).click()
    const nameDialog = page.getByRole('dialog', { name: 'Имя локального профиля' })
    await expect(nameDialog).toBeVisible()
    await nameDialog.getByRole('button', { name: 'Очистить имя профиля' }).click()
    await expect(nameDialog.getByLabel('Имя профиля', { exact: true })).toHaveValue('')
    await nameDialog.getByLabel('Имя профиля', { exact: true }).fill('Новый профиль ' + i)
    await nameDialog.getByRole('button', { name: 'Сохранить имя' }).click()
    await expect(menu).toContainText('Новый профиль ' + i)
    await expect(menu).toHaveAttribute('data-profile-mode', 'local')
    await expect(menu).toHaveAttribute('aria-expanded', 'false')
  }
  await menu.click()
  await page.getByRole('button', { name: 'Ещё', exact: true }).click()
  await expect(page.getByRole('button', { name: 'В облако', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Вернуться в облачный профиль/ })).toHaveCount(0)
  let profileCalls = 0
  let failPreparation = true
  await page.route(`**${fixturePath}/rest/v1/rpc/snapshot_e4_account_changes`, async route => {
    profileCalls++
    if (failPreparation) return route.fulfill({ status: 400, json: { code: 'TEST_FAILURE' } })
    await route.fallback()
  })
  await row(email).click()
  await expect(menu).toHaveAttribute('data-profile-mode','offline')
  await transfer.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect.poll(()=>profileCalls).toBeGreaterThan(0)
  await expect(menu.locator('[data-sync]')).toHaveAttribute('data-sync','unavailable')
  const beforeRetry=profileCalls
  await menu.click()
  await page.getByRole('button',{name:/^Синхронизация(?: [(][0-9]+[)])?$/}).click()
  const syncDialog=page.getByRole('dialog',{name:'Синхронизация',exact:true})
  await syncDialog.getByRole('button',{name:'Повторить проверку аккаунта',exact:true}).click()
  await expect.poll(()=>profileCalls).toBeGreaterThan(beforeRetry)
  await syncDialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await menu.click()
  if (!(await row('Новый профиль 1').isVisible())) await page.getByRole('button',{name:'Ещё',exact:true}).click()
  await row('Новый профиль 1').click()
  await expect(menu).toContainText('Новый профиль 1')
  failPreparation=false
  await menu.click()
  await expect(page.getByRole('button', { name: 'Зарегистрироваться', exact: true })).toBeVisible()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Пароль').fill('invalid-password')
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText('Неверный email или пароль.')
  expect(calls.filter(call => call.path === '/auth/v1/logout')).toHaveLength(0)
  await page.getByRole('button', { name: 'Ещё', exact: true }).click()
  await row(email).click()
  await transfer.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect(menu).toHaveAttribute('data-profile-mode', 'cloud')
  await expect(transfer).toHaveCount(0)
  await page.reload()
  await expect(menu).toHaveAttribute('data-profile-mode', 'cloud')
  await menu.click()
  await row('Новый профиль 1').click()
  await expect(menu).toContainText('Новый профиль 1')
  expect(calls.filter(call => call.path === '/auth/v1/token' || call.path === '/auth/v1/logout')).toHaveLength(2)
})

test('signs into a saved cloud profile using only its password', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const menu = page.locator('.profile-menu-trigger')
  const panel = page.getByRole('dialog', { name: 'Вход в аккаунт' })
  await menu.click()
  await panel.getByLabel('Email').fill(email)
  await panel.getByLabel('Пароль').fill(password)
  await panel.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(menu).toHaveAttribute('data-profile-mode', 'cloud')
  await menu.click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  await expect(menu).toHaveAttribute('data-profile-mode', 'linked')
  await page.reload()
  await expect(menu).toHaveAttribute('data-profile-mode', 'linked')
  await menu.click()
  await panel.getByRole('button', { name: 'Открыть сохранённый аккаунт', exact: true }).click()
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await expect(panel.getByLabel('Email', { exact: true })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Зарегистрироваться', exact: true })).toHaveCount(0)
  const signIn = panel.getByRole('button', { name: 'Войти', exact: true })
  const recover = panel.getByRole('button', { name: 'Забыли пароль?', exact: true })
  await expect(recover).toBeVisible()
  expect((await signIn.boundingBox())?.y).toBe((await recover.boundingBox())?.y)
  await expect(signIn).toHaveCSS('background-color', 'rgb(37, 99, 76)')
  await panel.getByLabel('Пароль').fill('invalid-password')
  await signIn.click()
  await expect(panel.getByRole('alert')).toHaveText('Неверный email или пароль.')
  await expect(panel.getByRole('alert')).toHaveCSS('color', 'rgb(156, 34, 34)')
  await panel.getByLabel('Пароль').fill(password)
  await signIn.click()
  await expect(menu).toHaveAttribute('data-profile-mode', 'cloud')
  expect(calls.filter(call => call.path === '/auth/v1/token').map(call => call.body.email)).toEqual([email, email, email])
})

test('syncs once after reconnect with a verified session after ten quick returns', async ({ page }) => {
  const calls = await mockCloud(page)
  const listId = '40000000-0000-4000-8000-000000000001'
  const targetId = '40000000-0000-4000-8000-000000000002'
  const itemId = '50000000-0000-4000-8000-000000000001'
  const row = { id: itemId, list_id: listId, name: 'Молоко', purchased: false, version: 1, created_at: '2026-11-22T00:00:00Z' }
  const source = { id: listId, owner_id: accountId, name: 'Продукты', kind: 'permanent', position: 0, revision: 1 }
  const target = { ...source, id: targetId, name: 'Покупки на завтра', position: 1 }
  const snapshot = { position: '1', lists: [source, target], items: [row] }
  let snapshots = 0
  let pulls = 0
  let changed = false
  await page.route(`**${fixturePath}/rest/v1/rpc/*account_changes`, async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/snapshot_e4_account_changes')) {
      snapshots++
      return route.fulfill({ json: snapshot })
    }
    if (!path.endsWith('/pull_e4_account_changes')) return route.fallback()
    pulls++
    const cursor = route.request().postDataJSON().p_after
    await route.fulfill({ json: changed && cursor === '1' ? [
      { event_position: '2', entity: 'item', list_id: listId, entity_id: itemId, deleted: false,
        snapshot: { ...row, purchased: true, version: 2 } },
    ] : [] })
  })
  await page.clock.install()
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Вход в аккаунт' })
  await dialog.getByLabel('Email').fill(email)
  await dialog.getByLabel('Пароль').fill(password)
  await dialog.getByRole('button', { name: 'Войти', exact: true }).click()
  const decline = page.getByRole('button', { name: 'Не синхронизировать', exact: true })
  const accountButton = page.getByRole('button', { name: 'Открыть аккаунт' })
  await expect(decline.or(accountButton)).toBeVisible()
  if (await decline.isVisible()) await decline.click()
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeVisible()
  // The throttle applies only to a healthy, idle workspace, not startup
  // requests that are still settling. Confirm the archive and sync state
  // before measuring the unchanged zero-extra-requests budget.
  const profileStatus = page.locator('.profile-menu-trigger [data-sync]')
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(page.getByRole('button', { name: 'Показать завершённые покупки', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Основные списки' }).click()
  await expect(profileStatus).toHaveAttribute('data-sync', 'synced')
  await page.clock.runFor(400)
  expect(snapshots).toBe(1)
  expect(pulls).toBe(0)
  const before = pulls
  const authBefore = calls.filter(call => call.path === '/auth/v1/user').length
  for (let index = 0; index < 10; index++) {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.clock.runFor(25)
  }
  await page.clock.runFor(300)
  expect(pulls).toBe(before)
  expect(calls.filter(call => call.path === '/auth/v1/user')).toHaveLength(authBefore)
  await page.context().setOffline(true)
  changed = true
  await page.context().setOffline(false)
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeChecked()
  expect(pulls).toBe(before + 1)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Объединить со списком', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
  await expect(page.getByRole('button', { name: source.name, exact: true })).toBeVisible()
  await page.getByRole('button', { name: target.name, exact: true }).click()
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toHaveCount(0)
  await page.getByRole('button', { name: source.name, exact: true }).click()
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeChecked()
  expect(calls.some(call => call.path === '/rest/v1/shopping_items')).toBe(false)
})

test('deletes the cloud workspace after a lost confirmation response and keeps local purchases', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Покупка локального профиля')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Покупка локального профиля' })).toBeVisible()
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  const account = page.getByRole('button', { name: /Открыть аккаунт/ })
  await account.click()
  await page.getByRole('button', { name: 'Удалить аккаунт', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Удаление облачного аккаунта' })
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  expect(calls.some(call => call.path.endsWith('/request_account_deletion'))).toBe(false)
  await page.getByRole('button', { name: 'Удалить аккаунт', exact: true }).click()
  await expect(dialog.getByLabel(/Напомнить мне по почте/)).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click()
  const code = dialog.getByLabel('Код подтверждения')
  await code.fill('222222')
  await dialog.getByRole('button', { name: 'Удалить аккаунт безвозвратно' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Код неверный')
  await code.fill(emailCode)
  await dialog.getByRole('button', { name: 'Удалить аккаунт безвозвратно' }).click()
  await expect(page.getByText('Облачный аккаунт удалён.', { exact: false })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Покупка локального профиля' })).toBeVisible()
  expect(calls.some(call => call.path.endsWith('/acknowledge_account_deletion_installation'))).toBe(false)
  expect(calls.find(call => call.path.endsWith('/register_account_deletion_installation'))).toBeDefined()
  expect(calls.find(call => call.path.endsWith('/request_account_deletion'))?.body).toEqual({ p_remind: false })
  await page.reload()
  await expect(account).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: 'Покупка локального профиля' })).toBeVisible()
})

test('recovers an interrupted deleted-account sign-out without reloading Safari', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { sessionStorage.setItem('test-copied-auth-trace', value) },
    } })
  })
  // Inspect only presence, never include fixture token contents in assertion output.
  const hasSavedSession = () => page.evaluate(() => Object.keys(localStorage).some(key => key.includes('auth-token')))
  const signOutPending = () => page.evaluate(() => localStorage.getItem('shopping-app:signout-pending:v1') === '1')
  let signOutRequests = 0
  await page.route(`**${fixturePath}/auth/v1/logout**`, async route => {
    signOutRequests++
    if (signOutRequests === 1) return route.fulfill({ status: 500, json: { code: 'unexpected_failure', msg: 'private@example.test token=secret' } })
    await route.fulfill({ status: 200, json: {} })
  })
  await page.goto('/shopping-app/')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Оставить в локальном профиле')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await page.getByRole('button', { name: /Открыть аккаунт/ }).click()
  expect(await hasSavedSession()).toBe(true)
  await page.getByRole('button', { name: 'Удалить аккаунт', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Удаление облачного аккаунта' })
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click()
  await dialog.getByLabel('Код подтверждения').fill(emailCode)
  await dialog.getByRole('button', { name: 'Удалить аккаунт безвозвратно' }).click()

  const retry = page.getByRole('button', { name: 'Повторить выход', exact: true })
  const localItem = page.getByRole('checkbox', { name: 'Оставить в локальном профиле' })
  await expect(retry).toBeVisible({ timeout: AUTH_TIMEOUT })
  await expect(page.getByRole('alert')).toContainText('Не удалось завершить выход')
  expect(signOutRequests).toBe(1) // Confirm the injected first HTTP 500 was exercised.
  expect(await signOutPending()).toBe(true)
  await expect(localItem).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Открыть аккаунт/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Скопировать диагностику входа' }).click()
  await expect(page.getByText('Диагностика скопирована без личных данных.')).toBeVisible()
  const exported = await page.evaluate(() => sessionStorage.getItem('test-copied-auth-trace') ?? '')
  const trace = JSON.parse(exported)
  expect(trace.events.filter((event: { stage: string }) => event.stage.startsWith('signout_'))).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: 'signout_local_requested' }),
    // auth-js 2.119.0 classifies HTTP 500 as retryable and drops the server code.
    expect.objectContaining({ stage: 'signout_sdk_error', code: 'http_500' }),
  ]))
  for (const secret of [email, password, accountId, session.access_token, session.refresh_token,
    'private@example.test', 'token=secret']) expect(exported).not.toContain(secret)
  await retry.click()
  // auth-js local signOut can already have removed the session before HTTP 500.
  // Retry must succeed, but a second network request is not its contract.
  await expect(page.getByText('Облачный аккаунт удалён.', { exact: false })).toBeVisible({ timeout: AUTH_TIMEOUT })
  await expect(localItem).toBeVisible()
  const completed = await page.evaluate(() => {
    const events = JSON.parse(sessionStorage.getItem('shopping-app:auth-stage-trace:v1') ?? '[]') as { stage: string; code?: string }[]
    const failed = events.findIndex(event => event.stage === 'signout_sdk_error' && event.code === 'http_500')
    const retried = events.findIndex((event, index) => index > failed && event.stage === 'signout_local_requested')
    return failed >= 0 && retried > failed && events.some((event, index) => index > retried && event.stage === 'signout_sdk_success')
  })
  expect(completed).toBe(true)
  expect(await signOutPending()).toBe(false)
  expect(await hasSavedSession()).toBe(false)
  await expect(retry).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Открыть аккаунт/ })).toHaveCount(0)
  expect(calls.filter(call => call.path.endsWith('/confirm_account_deletion'))).toHaveLength(1)
  await page.reload()
  await expect(page.getByRole('checkbox', { name: 'Оставить в локальном профиле' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Открыть аккаунт/ })).toHaveCount(0)
  expect(await hasSavedSession()).toBe(false)
  expect(await signOutPending()).toBe(false)
})

test('reports generic Auth 500 as server error without inventing a deletion', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.route(`**${fixturePath}/functions/v1/private-registration`, route =>
    route.fulfill({ status: 500, json: { code: 'unexpected_failure', message: 'Database error saving new user' } }))
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByRole('button', { name: 'Зарегистрироваться', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Регистрация аккаунта' })
  await dialog.getByLabel('Email').fill('unrelated@example.test')
  await dialog.getByLabel('Новый пароль').fill(password)
  await dialog.getByLabel('Повторите пароль').fill(password)
  await dialog.getByRole('button', { name: 'Зарегистрироваться', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('Сервер не смог выполнить регистрацию')
  await expect(dialog.getByRole('alert')).not.toContainText('24 часа')
  await expect(dialog.getByLabel('Код из письма')).toHaveCount(0)
  expect(calls.some(call => call.path.startsWith('/auth/v1/') || call.path.startsWith('/rest/v1/'))).toBe(false)
})

test('recovers a temporary installation registration failure before linking the local profile', async ({ page }) => {
  const calls = await mockCloud(page)
  let attempts = 0
  await page.route(`**${fixturePath}/rest/v1/rpc/register_account_deletion_installation`, route => {
    attempts++
    if (attempts === 1) return route.fulfill({ status: 503, json: { message: 'Temporarily unavailable' } })
    expect(route.request().postDataJSON()).toMatchObject({
      p_account: accountId, p_device: expect.any(String), p_proof: expect.any(String),
    })
    return route.fulfill({ json: true })
  })
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Покупки сохранены')
  await expect(page.getByRole('dialog', { name: 'Синхронизация локального профиля' })).toHaveCount(0)
  const transfer = page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
  await expect(transfer).toBeVisible({ timeout: AUTH_TIMEOUT })
  await transfer.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(page.locator('.profile-menu-trigger')).toHaveAttribute('data-profile-mode', 'cloud')
  expect(attempts).toBeGreaterThanOrEqual(2)
  expect(calls.filter(call => call.path === '/auth/v1/token')).toHaveLength(1)
})

test('reopens a signed-out linked account on the first restart after offline local edits', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
    .getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await profile.click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'linked')

  // Edit the linked local copy, reload Safari once, then sign in immediately.
  // Before this fix the server could accept credentials while the local
  // controller remained in guest state until a second page restart.
  await createNamedList(page, 'Локальный список после выхода')
  await expect(page.getByRole('heading', { name: 'Локальный список после выхода', exact: true })).toBeVisible()
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Сохранить локально после выхода')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Сохранить локально после выхода' })).toBeVisible()
  // Selecting a signed-out local copy is not an explicit request to sign in.
  for (const online of [true, false]) {
    await fixtureOnline(page, online)
    await profile.click()
    await page.getByRole('button', { name: 'Локальный профиль Мои покупки', exact: true }).click()
    await expect(profile).toHaveAttribute('data-profile-mode', 'local')
    await expect(profile).toHaveAttribute('aria-expanded', 'false')
    const before = calls.length
    await profile.click()
    await page.locator('.profile-option > button:first-child').filter({ hasText: email }).click()
    await expect(profile).toHaveAttribute('data-profile-mode', 'linked')
    await expect(profile).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByRole('dialog', { name: 'Вход в аккаунт' })).toHaveCount(0)
    await expect(page.getByRole('checkbox', { name: 'Сохранить локально после выхода' })).toBeVisible()
    await expect(page.getByLabel('Что нужно купить?', { exact: false })).toBeEnabled()
    expect(calls.slice(before)).toEqual([])
  }
  await fixtureOnline(page, true)
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode', 'linked')
  await expect(page.getByRole('checkbox', { name: 'Сохранить локально после выхода' })).toBeVisible()
  await profile.click()
  // The linked profile displays its own verified account login and password.
  await expect(page.locator('.account-full-email')).toHaveText(email)
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
  await expect(profile).toContainText(email)
  await expect(page.getByRole('button', { name: 'Войти в аккаунт' })).toHaveCount(0)
})


test('deletes a separate local profile from the cloud menu without changing the authorized account', async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Не переносить активную покупку')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await profile.click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await profile.click()
  const remove = page.getByRole('button', { name: 'Удалить локальный профиль «Мои покупки»', exact: true })
  await remove.click()
  const dialog = page.getByRole('dialog', { name: 'Удаление профиля' })
  await expect(dialog).toContainText('Все списки и история покупок будут безвозвратно удалены.')
  await expect(dialog.getByRole('checkbox', { name: 'Сохранить архив' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  if (!(await page.locator('#profile-menu').isVisible())) await profile.click()
  await expect(remove).toBeVisible()
  await remove.click()
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(remove).toHaveCount(0)
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await expect(profile).toContainText(email)
  expect(calls.filter(call => call.path === '/auth/v1/logout')).toHaveLength(0)
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await profile.click()
  await expect(remove).toHaveCount(0)
  expect(calls.filter(call => call.path === '/auth/v1/logout')).toHaveLength(0)
})


for (const failLogout of [false, true]) test(`removing the authorized local copy requires confirmed logout (failure=${failLogout})`, async ({ page }) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await profile.click()
  const remove = page.getByRole('button', { name: `Удалить локальный профиль «${email}»`, exact: true })
  await expect(remove).toBeEnabled()
  const readProfiles = () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('shopping-app')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise<{ cloudAccountId: string | null }[]>((resolve, reject) => {
        const request = db.transaction('localProfileRegistry').objectStore('localProfileRegistry').get('device')
        request.onsuccess = () => resolve(request.result.registry.profiles)
        request.onerror = () => reject(request.error)
      })
    } finally { db.close() }
  })
  await remove.click()
  const confirmation = page.getByRole('dialog',{name:'Удаление профиля'})
  await expect(confirmation).toContainText('Для безвозвратного удаления аккаунта необходимо воспользоваться кнопкой «Удалить аккаунт»')
  await expect(confirmation.getByText('Несинхронизированные изменения будут безвозвратно потеряны')).toHaveCount(0)
  await confirmation.getByRole('button',{name:'Отмена',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  expect(calls.filter(call => call.path === '/auth/v1/logout')).toHaveLength(0)
  expect((await readProfiles()).some(row => row.cloudAccountId === accountId)).toBe(true)
  let logoutObserved = false
  await page.route(`**${fixturePath}/auth/v1/logout**`, async route => {
    // Confirm that the local copy still exists when the logout request arrives.
    expect((await readProfiles()).some(row => row.cloudAccountId === accountId)).toBe(true)
    logoutObserved = true
    if (failLogout) await route.fulfill({ status: 400, json: { code: 'unexpected_failure', msg: 'Test logout failure' } })
    else await route.fallback()
  })
  await remove.click()
  await confirmation.getByRole('button',{name:'Удалить',exact:true}).click()
  if (failLogout) {
    await expect(page.getByRole('alert')).toContainText('Локальная копия не удалена')
    await expect(page.getByRole('button', { name: 'Повторить выход' })).toBeVisible()
    expect((await readProfiles()).some(row => row.cloudAccountId === accountId)).toBe(true)
  } else {
    await expect(profile).toHaveAttribute('data-profile-mode', 'local')
    await expect(profile).toContainText('Мои покупки')
    expect((await readProfiles()).some(row => row.cloudAccountId === accountId)).toBe(false)
    await page.reload()
    await expect(profile).toHaveAttribute('data-profile-mode', 'local')
    await profile.click()
    await expect(remove).toHaveCount(0)
  }
  expect(logoutObserved).toBe(true)
  expect(calls.filter(call => call.path === '/rest/v1/rpc/request_account_deletion')).toHaveLength(0)
})


test('recovers archive identity failure through common retry and resume without reload', async ({ page }) => {
  const calls = await mockCloud(page)
  // Distinct server snapshots prove that each recovery actually read and
  // applied the archive. A cleared error or a green profile is not proof.
  const completionIds = ['46000000-0000-4000-8000-000000000311', '46000000-0000-4000-8000-000000000312']
  const recoveredNames = ['Архив после ручного повтора', 'Архив после возврата']
  let phase = 0
  let denyAfterRead = false
  let fail = false
  const archiveReads: number[] = []
  await page.route(`**${fixturePath}/rest/v1/e4_archive_completions**`, async route => {
    const requestedPhase = phase
    archiveReads.push(requestedPhase)
    await route.fulfill({ json: requestedPhase === 0 ? [] : [{
      id: completionIds[requestedPhase - 1], owner_id: accountId, source_list_id: '46000000-0000-4000-8000-000000000310',
      source_list_name: 'Проверка восстановления архива', completed_at: '2026-11-27T03:00:00Z',
    }] })
  })
  await page.route(`**${fixturePath}/rest/v1/e4_archive_items**`, async route => {
    const filter = new URL(route.request().url()).searchParams.get('completion_id') ?? ''
    if (denyAfterRead) fail = true
    await route.fulfill({ json: completionIds.flatMap((completion_id, i) => filter.includes(completion_id)
      ? [{ completion_id, ordinal: 0, name: recoveredNames[i], quantity: null, unit: null }] : []) })
  })
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  const sync = profile.locator('[data-sync]')
  await profile.click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await page.getByRole('button', { name: /^Архив,/ }).click()
  const archive = page.getByRole('region', { name: 'Архив покупок' })
  const load = archive.getByRole('button', { name: 'Показать завершённые покупки', exact: true })
  const error = archive.getByText('Аккаунт не подтверждён', { exact: true })
  await expect(archive.getByText('В облачном архиве пока нет покупок.', { exact: true })).toBeVisible()
  await expect(load).toBeEnabled()
  await expect(sync).toHaveAttribute('data-sync', 'synced')
  fail = true
  await page.route(`**${fixturePath}/auth/v1/user**`, async route => {
    if (fail) await route.abort('failed')
    else await route.fallback()
  })
  const expectFailure = async () => {
    await load.click()
    await expect(error).toBeVisible()
    await expect(load).toBeEnabled()
    await expect(sync).toHaveAttribute('data-sync', 'error')
  }
  const expectRecovery = async (target: number, start: number) => {
    // Wait for this read's observable content and for the worker to settle;
    // profile synchronization is independent of the archive request.
    await expect(archive.getByText(recoveredNames[target - 1], { exact: true })).toBeVisible({ timeout: REMOTE_UPDATE_TIMEOUT })
    await expect(load).toBeEnabled()
    await expect(error).toHaveCount(0)
    await expect(sync).toHaveAttribute('data-sync', 'synced')
    expect(archiveReads).toContain(target)
    expect(calls.slice(start).some(call => call.path === '/auth/v1/user')).toBe(true)
    await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  }
  // A temporary client-side failure must not be treated as sign-out.
  await expectFailure()
  phase = 1
  fail = false
  let start = calls.length
  await page.getByRole('region', { name: 'Ошибка синхронизации' }).getByRole('button', { name: 'Повторить', exact: true }).click()
  await expectRecovery(1, start)

  // A reconnect in the background must not consume the next recovery.
  // Keep the previous archive snapshot visible until the foreground read.
  fail = true
  await expectFailure()
  await expect(archive.getByText(recoveredNames[0], { exact: true })).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  phase = 2
  fail = false
  start = calls.length
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(sync).toHaveAttribute('data-sync', 'error')
  expect(archiveReads).not.toContain(2)
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expectRecovery(2, start)
  await expect(archive.getByText(recoveredNames[0], { exact: true })).toHaveCount(0)

  // A new valid-looking archive response is not enough if independent
  // post-read Auth is unavailable. The durable old archive must survive.
  phase = 1
  denyAfterRead = true
  fail = false
  const paths: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith(fixturePath + '/')) paths.push(path.slice(fixturePath.length))
  })
  await load.click()
  await expect(archive.getByRole('alert')).toBeVisible({timeout:REMOTE_UPDATE_TIMEOUT})
  await expect(load).toBeEnabled()
  await expect(archive.getByText(recoveredNames[1], {exact:true})).toBeVisible()
  await expect(archive.getByText(recoveredNames[0], {exact:true})).toHaveCount(0)
  const itemRead=paths.indexOf('/rest/v1/e4_archive_items')
  expect(itemRead).toBeGreaterThanOrEqual(0)
  expect(paths.slice(itemRead+1)).toContain('/auth/v1/user')
  const ids=await page.evaluate(owner=>new Promise<string[]>((resolve,reject)=>{
    const open=indexedDB.open('shopping-app')
    open.onerror=()=>reject(open.error)
    open.onsuccess=()=>{
      const db=open.result
      const read=db.transaction('accountArchiveCache').objectStore('accountArchiveCache').get(owner)
      read.onsuccess=()=>{resolve((read.result?.snapshots??[]).map((row:{id:string})=>row.id));db.close()}
      read.onerror=()=>{reject(read.error);db.close()}
    }
  }),accountId)
  expect(ids).toContain(completionIds[1])
  expect(ids).not.toContain(completionIds[0])
  expect(calls.filter(call => call.path === '/auth/v1/logout')).toHaveLength(0)
})

const itemSyncList = '46000000-0000-4000-8000-000000000101'
const syncMilk = '46000000-0000-4000-8000-000000000201'
const syncBread = '46000000-0000-4000-8000-000000000202'
const syncCreated = '2026-11-27T03:00:00Z'
const syncSnapshot = {
  position: '3', lists: [{ id:itemSyncList, owner_id:accountId, name:'Проверка товаров',
    kind:'permanent', position:0, revision:2 }],
  items: [
    { id:syncMilk,list_id:itemSyncList,name:'Молоко',purchased:false,quantity:1,unit:'л',version:1,created_at:syncCreated },
    { id:syncBread,list_id:itemSyncList,name:'Хлеб',purchased:false,quantity:null,unit:null,version:1,created_at:syncCreated },
  ],
}
async function openItemSyncFixture(page: Page, rememberDecline = true) {
  const calls = await mockCloud(page)
  await page.route(`**${fixturePath}/rest/v1/rpc/snapshot_e4_account_changes**`, route => route.fulfill({ json:syncSnapshot }))
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email', {exact:true}).fill(email)
  await page.getByLabel('Пароль', {exact:true}).fill(password)
  await page.getByRole('button', {name:'Войти',exact:true}).click()
  if (rememberDecline) await page.getByRole('checkbox',{name:/Больше не спрашивать/}).check()
  await page.getByRole('button', {name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud')
  await page.getByRole('button', {name:'Проверка товаров',exact:true}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled({timeout:UI_TIMEOUT})
  return calls
}
async function fixtureOnline(page: Page, online: boolean) {
  // The fake server is local; exercise the app's connectivity event without
  // preventing the fixture's document from loading.
  await page.evaluate(value => {
    Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>value})
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  },online)
}
test('item indicators: offline add and update cancellation, independent item and stable slot', async ({page}) => {
  const calls = await openItemSyncFixture(page)
  await fixtureOnline(page,false)
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Отменяемая покупка')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  const pending = page.getByRole('button',{name:'Ожидание синхронизации — Отменяемая покупка',exact:true})
  await expect(pending).toBeVisible()
  await expect(page.getByRole('button',{name:'Удалить Отменяемая покупка',exact:true})).toHaveCount(0)
  await expect(page.getByRole('button',{name:'Изменить Отменяемая покупка',exact:true})).toBeDisabled()
  await expect(page.getByRole('checkbox',{name:'Отменяемая покупка',exact:true})).toBeDisabled()
  await expect(page.getByRole('button',{name:'Изменить Хлеб',exact:true})).toBeEnabled()
  await pending.click()
  const dialog = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  await expect(dialog).toContainText('Товара ранее не было')
  await dialog.getByRole('button',{name:'Перейти к товару',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await expect(pending).toBeVisible()
  await pending.click()
  await expect(dialog).toContainText('Товара ранее не было')
  await expect(dialog.getByRole('button',{name:'Повторить синхронизацию'})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Отменить изменения'}).click()
  await expect(dialog.getByRole('button',{name:/Отменяемая покупка/})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await expect(page.getByRole('checkbox',{name:'Отменяемая покупка',exact:true})).toHaveCount(0)
  await page.getByRole('button',{name:'Изменить Молоко',exact:true}).click()
  await page.getByLabel('Количество',{exact:true}).fill('3')
  await page.getByRole('button',{name:'Сохранить',exact:true}).click()
  const milk = page.getByRole('checkbox',{name:'Молоко · 3 л',exact:true})
  await expect(milk).toBeEnabled()
  await milk.click()
  await expect(milk).toBeChecked()
  await page.getByRole('button',{name:'Изменить Молоко',exact:true}).click()
  await page.getByLabel('Количество',{exact:true}).fill('4')
  await page.getByRole('button',{name:'Сохранить',exact:true}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 4 л',exact:true})).toBeChecked()
  await page.getByRole('button',{name:'Ожидание синхронизации — Молоко',exact:true}).click()
  await expect(dialog).toContainText('Молоко · 1 л')
  await expect(dialog).toContainText('Молоко · 4 л')
  await dialog.getByRole('button',{name:'Отменить изменения'}).click()
  await expect(dialog.getByRole('button',{name:/Молоко/})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled()
  await expect(page.getByRole('button',{name:'Удалить Молоко',exact:true})).toBeEnabled()
  await expect(page.getByRole('checkbox',{name:'Хлеб',exact:true})).toBeEnabled()
  expect(calls.filter(call=>call.path.endsWith('/push_e4_account_changes') || call.path.endsWith('/cancel_e4_item_edit'))).toHaveLength(0)
})
test('item indicators: error dialog, offline retry disabled and cancellation uses server receipt', async ({page}) => {
  await openItemSyncFixture(page)
  const writes: Record<string,unknown>[] = []
  await page.route(`**${fixturePath}/rest/v1/rpc/push_e4_account_changes**`, async route => {
    const body = route.request().postDataJSON()
    const operations = body.p_operations as Record<string,unknown>[]
    writes.push(...operations)
    await route.fulfill({json:operations.map(op=>({operation_id:op.operation_id,code:'P0001',message:'Test delivery failure'}))})
  })
  let cancelled: Record<string,unknown> | undefined
  await page.route(`**${fixturePath}/rest/v1/rpc/cancel_e4_item_edit**`, async route => {
    const body = route.request().postDataJSON()
    cancelled = body
    const op = body.p_original
    await route.fulfill({json:{operation_id:op.operation_id,cancellation_id:body.p_cancel,list_id:op.list_id,
      item_id:op.item_id,status:'cancelled',item_version:null,item:null}})
  })
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Ошибка доставки')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  const failed = page.getByRole('button',{name:'Ошибка синхронизации — Ошибка доставки',exact:true})
  await expect(failed).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'Ошибка доставки',exact:true}).locator('..')).not.toHaveAttribute('data-pending-edit', /.+/)
  await failed.click()
  const dialog = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  const retry = dialog.getByRole('button',{name:'Повторить синхронизацию'})
  await expect(retry).toBeEnabled()
  await fixtureOnline(page,false)
  await expect(retry).toBeDisabled()
  await dialog.getByRole('button',{name:'Отменить изменения'}).click()
  await expect(dialog.getByText('Отмена ожидает подтверждения сервера.')).toBeVisible()
  await dialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await expect(page.getByRole('button',{name:'Ожидание синхронизации — Ошибка доставки',exact:true})).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'Ошибка доставки',exact:true})).toBeDisabled()
  const sent = writes.length
  await fixtureOnline(page,true)
  await expect(page.getByRole('checkbox',{name:'Ошибка доставки',exact:true})).toHaveCount(0,{timeout:15000})
  expect(cancelled).toBeDefined()
  expect(cancelled?.p_original).toMatchObject(writes[0])
  expect(writes).toHaveLength(sent)
  await expect(page.getByRole('checkbox',{name:'Хлеб',exact:true})).toBeEnabled()
})

test('linked local edits survive a delayed successful password response and retry after visibility return', async ({ page }) => {
  await mockCloud(page)
  let delayNext = false
  let delayed = false
  await page.route(`**${fixturePath}/auth/v1/token**`, async route => {
    if (!delayNext) return route.fallback()
    delayNext = false
    delayed = true
    // Model a server that has accepted credentials but whose successful
    // response is not available before the browser Auth deadline.
    await new Promise(resolve => setTimeout(resolve, 8400))
    await route.fulfill({ json: session, headers: { 'x-supabase-api-version': '2024-01-01' } }).catch(() => {})
  })
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await page.getByRole('button', { name: /Войти в аккаунт/ }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('dialog', { name: 'Синхронизация локального профиля' })
    .getByRole('button', { name: 'Не синхронизировать', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud')
  await profile.click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'linked')
  await createNamedList(page, 'Локальные изменения')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Сохранить после тайм-аута')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const localItem = page.getByRole('checkbox', { name: 'Сохранить после тайм-аута' })
  await expect(localItem).toBeVisible()
  await profile.click()
  await page.getByLabel('Пароль').fill(password)
  delayNext = true
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Не удалось', { timeout: AUTH_TIMEOUT })
  expect(delayed).toBe(true)
  await expect(profile).toHaveAttribute('data-profile-mode', 'linked')
  await expect(localItem).toBeVisible()
  const events = await page.evaluate(() => JSON.parse(sessionStorage.getItem('shopping-app:auth-stage-trace:v1') ?? '[]'))
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: 'fetch_start', endpoint: 'password' }),
    expect.objectContaining({ stage: 'fetch_timeout', endpoint: 'password' }),
  ]))
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('online'))
  })
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(profile).toHaveAttribute('data-profile-mode', 'cloud', { timeout: AUTH_TIMEOUT })
})

test('bulk purchase marks coalesce offline for confirmed cloud items without sending new requests', async ({page}) => {
  const calls = await openItemSyncFixture(page)
  await fixtureOnline(page,false)
  const menu = page.getByRole('button',{name:'Завершить список',exact:true})
  const milk = page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})
  const bread = page.getByRole('checkbox',{name:'Хлеб',exact:true})
  await menu.click()
  await page.getByRole('menuitem',{name:'Отметить всё купленным',exact:true}).click()
  await expect(milk).toBeChecked()
  await expect(bread).toBeChecked()
  await expect(milk).toBeEnabled()
  await menu.click()
  await page.getByRole('menuitem',{name:'Снять все отметки',exact:true}).click()
  await expect(milk).not.toBeChecked()
  await expect(bread).not.toBeChecked()
  expect(calls.filter(call=>call.path.endsWith('/push_e4_account_changes'))).toHaveLength(0)
})

test('ordinary running update accepts bulk marks and a later edit before its immutable receipt', async ({page}) => {
  await openItemSyncFixture(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writes: Record<string,unknown>[] = []
  const receipts = new Map<string,{operation_id:unknown;item_version:number;list_revision:number}>()
  await page.route(`**${fixturePath}/rest/v1/rpc/push_e4_account_changes**`,async route => {
    const ops = route.request().postDataJSON().p_operations as Record<string,unknown>[]
    const first = writes.length === 0
    writes.push(...ops)
    if (first) await gate
    const results = ops.map(op => {
      const key = String(op.operation_id)
      let receipt = receipts.get(key)
      if (!receipt) {
        receipt = {operation_id:op.operation_id,item_version:Number(op.expected_version)+1,list_revision:3+receipts.size}
        receipts.set(key,receipt)
      }
      return {receipt}
    })
    await route.fulfill({json:results})
  })
  try {
    await page.getByRole('button',{name:'Изменить Молоко',exact:true}).click()
    await page.getByLabel('Количество',{exact:true}).fill('3')
    await page.getByRole('button',{name:'Сохранить',exact:true}).click()
    await expect.poll(()=>writes.length).toBeGreaterThan(0)
    const head = writes.find(op=>op.item_id===syncMilk)!
    expect(head).toMatchObject({expected_version:1,quantity:3,purchased:false})
    await expect(page.getByRole('checkbox',{name:'Молоко · 3 л',exact:true}).locator('..')).toHaveAttribute('data-pending-edit','edit')
    await expect(page.getByRole('checkbox',{name:'Молоко · 3 л',exact:true})).toBeEnabled()
    await page.getByRole('button',{name:'Завершить список',exact:true}).click()
    await page.getByRole('menuitem',{name:'Отметить всё купленным',exact:true}).click()
    await expect(page.getByRole('checkbox',{name:'Молоко · 3 л',exact:true})).toBeChecked()
    await expect(page.getByRole('checkbox',{name:'Хлеб',exact:true})).toBeChecked()
    await page.getByRole('button',{name:'Изменить Молоко',exact:true}).click()
    await page.getByLabel('Количество',{exact:true}).fill('4')
    await page.getByRole('button',{name:'Сохранить',exact:true}).click()
    await expect(page.getByRole('checkbox',{name:'Молоко · 4 л',exact:true})).toBeChecked()
    expect(writes.filter(op=>op.item_id===syncMilk)).toEqual([head])
    release()
    await expect.poll(()=>writes.filter(op=>op.item_id===syncMilk).length).toBeGreaterThan(1)
    const next = writes.find(op=>op.item_id===syncMilk&&op.operation_id!==head.operation_id)
    expect(next).toMatchObject({expected_version:2,quantity:4,purchased:true})
    await expect(page.getByRole('checkbox',{name:'Молоко · 4 л',exact:true})).toBeChecked()
    await expect(page.getByRole('checkbox',{name:'Хлеб',exact:true})).toBeChecked()
  } finally { release() }
})


test('item indicators: hidden unsent deletion is accessible and can be shown and undone without cloud writes', async ({page}) => {
  const calls = await openItemSyncFixture(page)
  const profile = page.locator('.profile-menu-trigger')
  const dialog = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  await profile.click()
  await page.getByRole('button',{name:'Синхронизация',exact:true}).click()
  await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
  // The confirmed empty workspace must stay open beyond the former auto-close delay.
  await page.waitForTimeout(3300)
  await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
  await dialog.getByRole('button',{name:'Закрыть синхронизацию',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await expect(profile).toHaveAttribute('aria-expanded','false')
  await fixtureOnline(page,false)
  await page.getByRole('button',{name:'Удалить Молоко',exact:true}).click()
  const pending = page.locator('.item-pending-delete').filter({hasText:'Молоко · 1 л'})
  await expect(pending).toHaveCount(0)
  await profile.click()
  await page.getByRole('button',{name:'Синхронизация (1)',exact:true}).click()
  await expect(dialog.getByRole('group',{name:'Ожидающие операции'})).toContainText('Молоко')
  await expect(dialog.getByRole('button',{name:'Отменить удаление'})).toBeEnabled()
  await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toHaveCount(0)
  await expect(dialog.getByRole('status')).toContainText('Нет связи')
  await expect(dialog.getByRole('button',{name:'Перейти к товару'})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Перейти к списку «Проверка товаров»',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button',{name:'Настройки',exact:true}).click()
  const settings = page.getByRole('dialog',{name:'Настройки приложения'})
  await settings.getByRole('checkbox',{name:/Отображать удаляемые/}).check()
  await settings.getByRole('button',{name:'Сохранить',exact:true}).click()
  await expect(pending).toBeVisible()
  await expect(pending.locator('.pending-delete-text')).toHaveCSS('text-decoration-style','double')
  await expect(pending.getByRole('img',{name:'Удаление ожидает подтверждения'})).toBeVisible()
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  await expect(pending.getByRole('button',{name:'Изменить Молоко'})).toBeDisabled()
  await expect(page.getByText('Осталось: 1',{exact:true})).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'Хлеб',exact:true})).toBeEnabled()
  await pending.getByRole('button',{name:'Ожидание синхронизации — Молоко'}).click()
  await expect(dialog).toContainText('Молоко · 1 л')
  await dialog.getByRole('button',{name:'Отменить удаление'}).click()
  await expect(dialog.getByRole('button',{name:/Молоко/})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled()
  await expect(pending).toHaveCount(0)
  await expect(page.getByText('Осталось: 2',{exact:true})).toBeVisible()
  expect(calls.filter(call=>call.path.endsWith('/push_e4_account_changes') || call.path.endsWith('/cancel_e4_item_edit'))).toHaveLength(0)
})


test('SYNC-UI: new durable work interrupts confirmed success and remains accessible in both styles', async ({page}) => {
  await openItemSyncFixture(page)
  const profile = page.locator('.profile-menu-trigger')
  const dialog = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  const settings = page.getByRole('dialog',{name:'Настройки приложения'})
  const changeStyle = async (size: 'Стандартный' | 'Крупный') => {
    await page.getByRole('button',{name:'Настройки',exact:true}).click()
    await settings.getByRole('radio',{name:size+' (горизонтальная лента)',exact:true}).check()
    await settings.getByRole('radio',{name:size,exact:true}).check()
    await settings.getByRole('button',{name:'Сохранить',exact:true}).click()
  }
  await changeStyle('Стандартный')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writes: Record<string,unknown>[] = []
  const rpc = `**${fixturePath}/rest/v1/rpc/push_e4_account_changes**`
  await page.route(rpc,async route => {
    writes.push(...route.request().postDataJSON().p_operations)
    await gate
    await route.fulfill({status:503,json:{message:'Held test write'}})
  })
  try {
    const input = page.getByLabel('Что нужно купить?',{exact:false})
    await input.fill('Новая операция во время успеха')
    await profile.click()
    await page.getByRole('button',{name:'Синхронизация',exact:true}).click()
    await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    // Inject a late submission callback, not a physical tap through the modal.
    // Exercise the real purchase-entry button now that submission is form-free.
    // The durable queue and ledger must still publish the new work.
    await page.evaluate(() => {
      const add = document.querySelector<HTMLButtonElement>('button[aria-label="Добавить товар"]')
      if (!add || add.disabled) throw new Error('Purchase action unavailable')
      add.click()
    })
    await expect(dialog.getByRole('group',{name:'Ожидающие операции'})).toContainText('Новая операция во время успеха')
    await expect.poll(()=>writes.length).toBeGreaterThan(0)
    await expect(page.getByRole('checkbox',{name:'Новая операция во время успеха',exact:true,includeHidden:true}).locator('..')).toHaveAttribute('data-pending-edit','add')
    await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toHaveCount(0)
    // Observe beyond the original 3 s success deadline while the write is held.
    await page.waitForTimeout(3200)
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.sync-workspace-row').filter({hasText:'Новая операция во время успеха'})).toBeVisible()
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await dialog.getByRole('button',{name:'Закрыть синхронизацию',exact:true}).click()
    await expect(input).toHaveValue('')
    await expect(page.getByRole('heading',{name:'Проверка товаров',exact:true})).toBeVisible()
    await changeStyle('Крупный')
    await profile.click()
    await page.getByRole('button',{name:'Синхронизация (1)',exact:true}).click()
    await expect(dialog.locator('.sync-workspace-row').filter({hasText:'Новая операция во время успеха'})).toBeVisible()
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await expect(dialog.getByText('Все данные синхронизированы',{exact:true})).toHaveCount(0)
    await dialog.getByRole('button',{name:'Закрыть синхронизацию',exact:true}).click()
  } finally { release() }
})

test('SYNC-RECOVERY retries the saved session and sends its persisted queue after restart', async ({page}) => {
  await openItemSyncFixture(page)
  const profile = page.locator('.profile-menu-trigger')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  await fixtureOnline(page,false)
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','offline')
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Покупка из сохранённой очереди')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Покупка из сохранённой очереди',exact:true})).toBeVisible()

  let authAvailable = false
  let rejected = false
  let writeAvailable = false
  const attempts: Record<string, unknown>[][] = []
  await page.route(`**${fixturePath}/auth/v1/user**`, async route => {
    if (rejected) await route.fulfill({status:401,json:{code:'session_not_found',msg:'Session revoked'}})
    else if (!authAvailable) await route.abort('failed')
    else await route.fallback()
  })
  await page.route(`**${fixturePath}/rest/v1/rpc/push_e4_account_changes**`, async route => {
    const operations = route.request().postDataJSON().p_operations as Record<string,unknown>[]
    attempts.push(operations)
    if (!writeAvailable) return route.abort('failed')
    await route.fulfill({json:operations.map(op => ({
      receipt:{operation_id:op.operation_id,item_version:1,list_revision:3},
    }))})
  })
  await page.reload()
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','unavailable')
  expect(attempts).toHaveLength(0)
  await expect(page.getByRole('checkbox',{name:'Покупка из сохранённой очереди',exact:true})).toBeVisible()
  // Account checking is retried in the existing synchronization workspace,
  // not in a second page-level block or the profile menu.
  const retryAccount = page.getByRole('button',{name:'Повторить проверку аккаунта',exact:true})
  await expect(retryAccount).toHaveCount(0)
  await profile.click()
  await expect(retryAccount).toHaveCount(0)
  await page.getByRole('button',{name:/^Синхронизация(?: \(\d+\))?$/}).click()
  const syncDialog = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  await expect(syncDialog.getByRole('button',{name:'Повторить проверку аккаунта',exact:true})).toBeVisible()
  await syncDialog.getByRole('button',{name:'Закрыть синхронизацию'}).click()

  // Recover the session using only the scheduled retry. Fail the first write.
  authAvailable = true
  await expect.poll(() => attempts.length,{timeout:15000}).toBeGreaterThan(0)
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','error')
  writeAvailable = true
  // Reconnect and manual retry share one owner. The retry must carry exactly
  // the same operation ID, item ID and payload as the ambiguous write.
  const before = attempts[0]
  await profile.click()
  await page.getByRole('button',{name:'Повторить синхронизацию',exact:true}).click()
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced',{timeout:15000})
  expect(attempts.length).toBeGreaterThanOrEqual(2)
  expect(attempts.slice(1).every(batch => JSON.stringify(batch) === JSON.stringify(before))).toBe(true)

  rejected = true
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})))
  // A freshly synced account has a 30 s healthy-idle throttle. A reconnect
  // forces the check even inside that window.
  await fixtureOnline(page,false)
  await fixtureOnline(page,true)
  await expect(page.getByText('Войдите в облачный аккаунт повторно.',{exact:true})).toBeVisible()
  await expect(profile).not.toHaveAttribute('data-profile-mode','cloud')
  await expect(page.getByText('Войдите для синхронизации',{exact:true})).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'Покупка из сохранённой очереди',exact:true})).toBeVisible()
  const exchanges = attempts.length
  if (!(await page.locator('#profile-menu').isVisible())) await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await expect(page.getByRole('checkbox',{name:'Покупка из сохранённой очереди',exact:true})).toHaveCount(0)
  expect(attempts).toHaveLength(exchanges)
})

test('SYNC-RECOVERY keeps the chosen local profile when cloud verification finishes late', async ({page}) => {
  await openItemSyncFixture(page)
  const profile = page.locator('.profile-menu-trigger')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  let checking = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**${fixturePath}/auth/v1/user**`, async route => {
    checking = true
    await gate
    await route.fallback()
  })
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(() => checking).toBe(true)
    await profile.click()
    await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
    await expect(profile).toHaveAttribute('data-profile-mode','local')
    release()
    await expect(page.getByRole('button',{name:'Проверка товаров',exact:true})).toHaveCount(0)
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(profile).toHaveAttribute('data-profile-mode','local')
  } finally { release() }
})

test('SYNC-UI 5.2 shares the active archive read during recovery without extending profile sync', async ({page}) => {
  await openItemSyncFixture(page)
  const sync = page.locator('.profile-menu-trigger [data-sync]')
  await expect(sync).toHaveAttribute('data-sync','synced')
  // Settle the initial archive worker before measuring the next document.
  // Opening the archive joins an existing read or starts a new one.
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === fixturePath + '/rest/v1/e4_archive_completions' && response.ok(), { timeout: REMOTE_UPDATE_TIMEOUT }),
    page.getByRole('button', { name: /^Архив,/ }).click(),
  ])
  const initialArchive = page.getByRole('region', { name: 'Архив покупок' })
  await expect(initialArchive.getByText('В облачном архиве пока нет покупок.', { exact: true })).toBeVisible({ timeout: REMOTE_UPDATE_TIMEOUT })
  await expect(initialArchive.getByRole('button', { name: 'Показать завершённые покупки', exact: true })).toBeEnabled()
  await expect(sync).toHaveAttribute('data-sync','synced')
  let reads = 0
  let archiveFinished = false
  let forcedPulls = 0
  let holdPull = false
  let releaseArchive!: () => void
  let releasePull!: () => void
  const archiveGate = new Promise<void>(resolve => { releaseArchive = resolve })
  const pullGate = new Promise<void>(resolve => { releasePull = resolve })
  await page.route(`**${fixturePath}/rest/v1/e4_archive_completions**`, async route => {
    reads++
    await archiveGate
    await route.fulfill({json:[]})
    archiveFinished = true
  })
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes**`, async route => {
    if (holdPull) {
      forcedPulls++
      await pullGate
    }
    await route.fallback()
  })
  try {
    await page.reload()
    await expect.poll(() => reads, { timeout: REMOTE_UPDATE_TIMEOUT }).toBeGreaterThan(0)
    // The initial profile recovery must finish while the archive is
    // deliberately blocked, regardless of runner/browser scheduling.
    await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
    expect(archiveFinished).toBe(false)
    expect(reads).toBe(1)
    // Force a new foreground recovery and hold its own pull to prove the
    // observed green state belongs to this recovery, not the previous one.
    holdPull = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(() => forcedPulls, { timeout: REMOTE_UPDATE_TIMEOUT }).toBeGreaterThan(0)
    await expect(sync).toHaveAttribute('data-sync','syncing')
    releasePull()
    await expect(sync).toHaveAttribute('data-sync','synced',{timeout:REMOTE_UPDATE_TIMEOUT})
    expect(archiveFinished).toBe(false)
    expect(reads).toBe(1)
    releaseArchive()
    await expect.poll(() => archiveFinished, { timeout: REMOTE_UPDATE_TIMEOUT }).toBe(true)
    expect(reads).toBe(1)
  } finally {
    releasePull()
    releaseArchive()
  }
})

test('AR-2 cold local restart with a saved session makes no cloud requests until explicit activation', async ({page}) => {
  const calls = await mockCloud(page)
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email', {exact:true}).fill(email)
  await page.getByLabel('Пароль', {exact:true}).fill(password)
  await page.getByRole('button', {name:'Войти',exact:true}).click()
  await page.getByRole('button', {name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced')
  await profile.click()
  await page.getByRole('button', {name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Локальная покупка AR-2')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Локальная покупка AR-2'})).toBeVisible()
  const warmBefore = calls.length
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))
  })
  await page.clock.install()
  await page.clock.runFor(65000)
  expect(calls.slice(warmBefore)).toEqual([])
  // Force a cold document without the old sessionStorage preference.
  // Expire only this synthetic fixture's cached token to expose an SDK
  // initialization/refresh that would otherwise be invisible on startup.
  await page.evaluate(() => {
    sessionStorage.removeItem('shopping-show-local-workspace')
    for (const key of Object.keys(localStorage)) {
      if (!key.includes('auth-token')) continue
      const value = JSON.parse(localStorage.getItem(key)!)
      if (value?.access_token) localStorage.setItem(key,JSON.stringify({...value,expires_at:1}))
    }
  })
  const before = calls.length
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await expect(page.getByRole('checkbox',{name:'Локальная покупка AR-2'})).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))
  })
  await page.clock.runFor(65000)
  expect(calls.slice(before)).toEqual([])
  await profile.click()
  await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()
  await page.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:AUTH_TIMEOUT})
  expect(calls.slice(before).some(call => call.path === '/auth/v1/user')).toBe(true)
})

test('AR-3 repeated lifecycle wakes join a held recovery pull without a redundant read', async ({page}) => {
  await page.clock.install()
  await openItemSyncFixture(page)
  const sync = page.locator('.profile-menu-trigger [data-sync]')
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await page.clock.runFor(400)
  let pulls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes**`, async route => {
    pulls++
    if (pulls === 1) await gate
    await route.fallback()
  })
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect.poll(() => pulls,{timeout:REMOTE_UPDATE_TIMEOUT}).toBe(1)
    await expect(sync).toHaveAttribute('data-sync','syncing')
    for (let i=0;i<5;i++) {
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await page.clock.runFor(25)
    }
    expect(pulls).toBe(1)
    release()
    await expect(sync).toHaveAttribute('data-sync','synced',{timeout:REMOTE_UPDATE_TIMEOUT})
    await page.clock.runFor(400)
    expect(pulls).toBe(1)
  } finally { release() }
})

test('AR-7 a healthy foreground return reuses readiness and reconnect still refreshes the feed', async ({page}) => {
  await page.clock.install()
  const calls = await openItemSyncFixture(page)
  const sync = page.locator('.profile-menu-trigger [data-sync]')
  await expect(sync).toHaveAttribute('data-sync', 'synced', {timeout:INITIAL_SYNC_TIMEOUT})
  // The profile can report success before its independent archive read ends.
  await expect.poll(() => {
    const archive = calls.findIndex(call => call.path === '/rest/v1/e4_archive_completions')
    return archive >= 0 && calls.slice(archive + 1).some(call => call.path === '/auth/v1/user')
  }).toBe(true)
  await page.clock.runFor(400)
  const before = calls.length
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', {configurable:true, value:'hidden'})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(100)
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(400)
  await expect(sync).toHaveAttribute('data-sync', 'synced')
  await expect(page.getByRole('checkbox', {name:'Молоко · 1 л',exact:true})).toBeEnabled()
  // A renewed Auth subscription may verify INITIAL_SESSION once.
  const resumed = calls.slice(before)
  expect(resumed.filter(call => call.path !== '/auth/v1/user')).toEqual([])
  expect(resumed.length).toBeLessThanOrEqual(1)

  await fixtureOnline(page, false)
  await expect(sync).toHaveAttribute('data-sync', 'offline')
  await fixtureOnline(page, true)
  await expect.poll(() => calls.slice(before).some(call =>
    call.path === '/rest/v1/rpc/pull_e4_account_changes')).toBe(true)
  await expect(sync).toHaveAttribute('data-sync', 'synced')
})

test('AR-4 activation probes only its UUID and successful guarded sync does not repeat status', async ({page}) => {
  const calls = await openItemSyncFixture(page)
  const profile = page.locator('.profile-menu-trigger')
  const sync = profile.locator('[data-sync]')
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  const inactive = '66000000-0000-4000-8000-000000000101'
  // Add a second linked profile to this disposable browser fixture only.
  await page.evaluate(account => new Promise<void>((resolve,reject) => {
    const opening = indexedDB.open('shopping-app')
    opening.onerror = () => reject(opening.error)
    opening.onsuccess = () => {
      const db = opening.result
      const tx = db.transaction('localProfileRegistry','readwrite')
      const store = tx.objectStore('localProfileRegistry')
      const get = store.get('device')
      get.onsuccess = () => {
        const saved = get.result
        saved.registry.profiles.push({id:crypto.randomUUID(),cloudAccountId:account,
          login:'inactive@example.test',createdAt:Date.now()})
        store.put(saved)
      }
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
  }),inactive)
  const statuses = () => calls.filter(c => c.path.endsWith('/account_deletion_installation_status'))
  const before = statuses().length
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:AUTH_TIMEOUT})
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  expect(statuses().slice(before).map(c=>c.body.p_account)).toEqual([accountId])
  const prior = statuses().length
  let pulls = 0
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes**`, async route => {
    pulls++
    await route.fallback()
  })
  await fixtureOnline(page,false)
  await fixtureOnline(page,true)
  await expect.poll(()=>pulls,{timeout:REMOTE_UPDATE_TIMEOUT}).toBeGreaterThan(0)
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:REMOTE_UPDATE_TIMEOUT})
  expect(statuses()).toHaveLength(prior)
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await page.clock.install()
  const localBefore = statuses().length
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await page.clock.runFor(65_000)
  expect(statuses()).toHaveLength(localBefore)
})

test('AR-4 same-email new UUID blocks unknown old status and purges only a confirmed deleted copy', async ({page}) => {
  const identity = {user,session}
  const calls = await mockCloud(page,false,{removed:false},identity)
  await page.goto('/shopping-app/')
  const profile = page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email',{exact:true}).fill(email)
  await page.getByLabel('Пароль',{exact:true}).fill(password)
  await page.getByRole('button',{name:'Войти',exact:true}).click()
  await page.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud')
  await profile.click()
  await page.getByRole('button',{name:'Выйти',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','linked')
  await createNamedList(page,'Старый локальный список AR-4')
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Не переносить старый UUID')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Не переносить старый UUID'})).toBeVisible()
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  const newAccount = '66000000-0000-4000-8000-000000000102'
  identity.user = {...user,id:newAccount}
  identity.session = {...session,user:identity.user,refresh_token:'new-refresh',
    access_token:token({alg:'HS256',typ:'JWT'})+'.'+token({sub:newAccount,exp:Math.floor(Date.now()/1000)+3600})+'.test'}
  let oldStatus: 'unconfirmed' | 'deleted' = 'unconfirmed'
  const queries: string[] = []
  await page.route(`**${fixturePath}/rest/v1/rpc/account_deletion_installation_status`, route => {
    const account = route.request().postDataJSON().p_account as string
    queries.push(account)
    return route.fulfill({json:account===accountId?oldStatus:'unconfirmed'})
  })
  const localState = () => page.evaluate(old => new Promise<{linked:string[];oldWork:number}>((resolve,reject) => {
    const opening=indexedDB.open('shopping-app')
    opening.onerror=()=>reject(opening.error)
    opening.onsuccess=()=>{
      const db=opening.result
      const tx=db.transaction(['localProfileRegistry','accountOperations','accountDraftLists','accountItems'])
      const registry=tx.objectStore('localProfileRegistry').get('device')
      const ops=tx.objectStore('accountOperations').index('byAccount').count(old)
      const drafts=tx.objectStore('accountDraftLists').index('byAccount').count(old)
      const items=tx.objectStore('accountItems').index('byAccount').count(old)
      tx.oncomplete=()=>{
        const linked=registry.result.registry.profiles.flatMap((p:{cloudAccountId:string|null})=>p.cloudAccountId?[p.cloudAccountId]:[])
        const oldWork=ops.result+drafts.result+items.result
        db.close();resolve({linked,oldWork})
      }
      tx.onerror=()=>{db.close();reject(tx.error)}
    }
  }),accountId)
  const previous = await localState()
  expect(previous.linked).toContain(accountId)
  expect(previous.oldWork).toBeGreaterThan(0)
  await profile.click()
  const panel=page.getByRole('dialog',{name:'Вход в аккаунт'})
  await panel.getByLabel('Email',{exact:true}).fill(email)
  await panel.getByLabel('Пароль',{exact:true}).fill('invalid-password')
  await panel.getByRole('button',{name:'Войти',exact:true}).click()
  await expect(panel.getByRole('alert')).toHaveText('Неверный email или пароль.')
  expect(queries).toEqual([])
  await panel.getByLabel('Пароль',{exact:true}).fill(password)
  await panel.getByRole('button',{name:'Войти',exact:true}).click()
  await expect(panel.getByRole('alert')).toContainText('Не удалось подтвердить удаление прежнего аккаунта')
  expect(queries).toEqual([accountId])
  expect(await localState()).toEqual(previous)
  oldStatus='deleted'
  await panel.getByLabel('Пароль',{exact:true}).fill(password)
  await panel.getByRole('button',{name:'Войти',exact:true}).click()
  const decline=page.getByRole('button',{name:'Не синхронизировать',exact:true})
  const cloud=page.getByRole('button',{name:/Открыть аккаунт/})
  await expect(decline.or(cloud)).toBeVisible({timeout:AUTH_TIMEOUT})
  if(await decline.isVisible())await decline.click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:AUTH_TIMEOUT})
  await expect.poll(localState).toEqual({linked:[newAccount],oldWork:0})
  expect(queries.filter(id=>id===accountId)).toHaveLength(2)
  expect(calls.some(c=>c.path.endsWith('/acknowledge_account_deletion_installation'))).toBe(false)
})

test('AR-5 removes only the signed-out cloud copy and its pending changes offline after explicit consent', async ({page})=>{
  const calls=await mockCloud(page)
  await page.goto('/shopping-app/')
  const profile=page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email',{exact:true}).fill(email)
  await page.getByLabel('Пароль',{exact:true}).fill(password)
  await page.getByRole('button',{name:'Войти',exact:true}).click()
  await page.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud')
  await profile.click()
  await page.getByRole('button',{name:'Выйти',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','linked')
  await fixtureOnline(page,false)
  await createNamedList(page,'Копия с очередью AR-5')
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Неотправленная покупка')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Неотправленная покупка',exact:true})).toBeVisible()
  const before=calls.length
  const localState=()=>page.evaluate(account=>new Promise<{linked:boolean;queued:number;items:number;other:number}>((resolve,reject)=>{
    const open=indexedDB.open('shopping-app')
    open.onerror=()=>reject(open.error)
    open.onsuccess=()=>{
      const db=open.result
      const tx=db.transaction(['localProfileRegistry','accountOperations','accountDraftLists','accountItems'])
      const registry=tx.objectStore('localProfileRegistry').get('device')
      const ops=tx.objectStore('accountOperations').index('byAccount').count(account)
      const drafts=tx.objectStore('accountDraftLists').index('byAccount').count(account)
      const items=tx.objectStore('accountItems').index('byAccount').count(account)
      tx.oncomplete=()=>{
        const profiles=registry.result.registry.profiles as {cloudAccountId:string|null}[]
        db.close();resolve({linked:profiles.some(p=>p.cloudAccountId===account),queued:ops.result+drafts.result,items:items.result,
          other:profiles.filter(p=>p.cloudAccountId===null).length})
      }
      tx.onerror=()=>{db.close();reject(tx.error)}
    }
  }),accountId)
  const saved=await localState()
  expect(saved.queued).toBeGreaterThan(0)
  await profile.click()
  const remove=page.getByRole('button',{name:`Удалить локальный профиль «${email}»`,exact:true})
  const dialog=page.getByRole('dialog',{name:'Удаление профиля'})
  await remove.click()
  await expect(dialog).toContainText('Для безвозвратного удаления аккаунта необходимо авторизоваться')
  await expect(dialog).toContainText('Несинхронизированные изменения будут безвозвратно потеряны')
  await expect(dialog.getByRole('checkbox',{name:'Сохранить архив'})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Отмена',exact:true}).click()
  expect(await localState()).toEqual(saved)
  await remove.click()
  await dialog.getByRole('button',{name:'Удалить',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  expect(await localState()).toEqual({linked:false,queued:0,items:0,other:saved.other})
  expect(calls.slice(before)).toEqual([])
})

test('AR-5 explicitly transfers a single archive from local mode with a retained session',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  await fixtureOnline(page,false)
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Очередь не относится к архиву')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Очередь не относится к архиву',exact:true})).toBeVisible()
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await fixtureOnline(page,true)
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Перенесённая история AR-5')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  const item=page.getByRole('checkbox',{name:'Перенесённая история AR-5',exact:true})
  await item.click()
  await expect(item).toBeChecked()
  await page.getByRole('button',{name:'Завершить список',exact:true}).click()
  await page.getByRole('menuitem',{name:'Завершить список',exact:true}).click()
  await page.getByRole('button',{name:'Завершить: отмеченные',exact:true}).click()
  await expect(item).toHaveCount(0)
  const sent:Record<string,unknown>[]=[]
  const archiveId=crypto.randomUUID()
  let completion:Record<string,unknown>|undefined
  let archiveItems:Record<string,unknown>[]=[]
  await page.route(`**${fixturePath}/rest/v1/rpc/import_e4_profile_merge`,route=>{
    const body=route.request().postDataJSON()
    sent.push(body)
    const source=body.p_snapshot.archives[0]
    completion={id:archiveId,owner_id:accountId,source_list_id:source.sourceListId,source_list_name:source.name,
      completed_at:new Date(source.completedAt).toISOString(),operation_id:body.p_operation}
    archiveItems=source.items.map((row:{name:string;quantity?:number;unit?:string},ordinal:number)=>({
      completion_id:archiveId,ordinal,name:row.name,quantity:row.quantity??null,unit:row.unit??null}))
    return route.fulfill({json:{lists:{},items:[],archives:[archiveId]}})
  })
  await page.route(`**${fixturePath}/rest/v1/e4_archive_completions**`,route=>route.fulfill({json:completion?[completion]:[]}))
  await page.route(`**${fixturePath}/rest/v1/e4_archive_items**`,route=>route.fulfill({json:archiveItems}))
  const pending=()=>page.evaluate(account=>new Promise<{ordinary:number;archive:number}>((resolve,reject)=>{
    const open=indexedDB.open('shopping-app')
    open.onerror=()=>reject(open.error)
    open.onsuccess=()=>{
      const db=open.result
      const tx=db.transaction(['accountOperations','guestImports'])
      const ordinary=tx.objectStore('accountOperations').index('byAccount').count(account)
      const imports=tx.objectStore('guestImports').getAll()
      tx.oncomplete=()=>{db.close();resolve({ordinary:ordinary.result,archive:imports.result.filter(b=>b.accountId===account&&!b.imported&&b.archiveOnly).length})}
      tx.onerror=()=>{db.close();reject(tx.error)}
    }
  }),accountId)
  const original=await pending()
  expect(original.ordinary).toBeGreaterThan(0)
  const before=calls.length
  await profile.click()
  await page.getByRole('button',{name:'Удалить локальный профиль «Мои покупки»',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'Удаление профиля'})
  await dialog.getByRole('checkbox',{name:'Сохранить архив',exact:true}).check()
  await expect(dialog).toContainText('История покупок будет сохранена в профиле '+email)
  await dialog.getByRole('button',{name:'Удалить',exact:true}).click()
  await expect.poll(()=>sent.length,{timeout:INITIAL_SYNC_TIMEOUT}).toBe(1)
  await expect.poll(pending,{timeout:INITIAL_SYNC_TIMEOUT}).toEqual(original)
  await expect(profile).toHaveAttribute('data-profile-mode','linked')
  expect(sent[0]).toMatchObject({p_account:accountId,p_snapshot:{lists:[],items:[],archives:[{items:[{name:'Перенесённая история AR-5'}]}]}})
  expect(calls.slice(before).filter(c=>/push_e4_account_changes|pull_e4_account_changes|snapshot_e4_account_changes|\/auth\/v1\/logout|account_deletion_installation_status/.test(c.path))).toEqual([])
})


test('AR-6 linked activation cannot start Auth after its shared status deadline',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await page.clock.install()
  let observed=false,release!:()=>void
  const held=new Promise<void>(resolve=>{release=resolve})
  await page.route(`**${fixturePath}/rest/v1/rpc/account_deletion_installation_status`,async route=>{
    observed=true
    await held
    await route.fulfill({json:'active'}).catch(()=>{})
  })
  const before=calls.length
  try{
    await profile.click()
    await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()
    await expect.poll(()=>observed).toBe(true)
    const input=page.getByLabel('Что нужно купить?',{exact:false})
    await expect(profile).toHaveAttribute('data-profile-mode','offline')
    await expect(input).toBeDisabled()
    await page.clock.runFor(3100)
    await expect(input).toBeEnabled()
    await page.clock.runFor(12_000)
    release()
    await page.clock.runFor(200)
    expect(calls.slice(before).filter(c=>c.path==='/auth/v1/user'||c.path==='/auth/v1/token')).toEqual([])
    await expect(profile).toHaveAttribute('data-profile-mode','offline')
    await expect(page.getByRole('dialog',{name:'Вход в аккаунт'})).toHaveCount(0)
    await page.unroute(`**${fixturePath}/rest/v1/rpc/account_deletion_installation_status`)
    await profile.click()
    await page.getByRole('button',{name:/^Синхронизация(?: [(][0-9]+[)])?$/}).click()
    await page.getByRole('button',{name:'Повторить проверку аккаунта',exact:true}).click()
    await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:AUTH_TIMEOUT})
  }finally{release()}
})


test('AR-8.1 cold bound cloud profile shares verification but retains independent post-archive check',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  const sync=profile.locator('[data-sync]')
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>{
    const archive=calls.findIndex(c=>c.path==='/rest/v1/e4_archive_completions')
    return archive>=0&&calls.slice(archive+1).some(c=>c.path==='/auth/v1/user')
  }).toBe(true)
  await page.evaluate(()=>sessionStorage.removeItem('shopping-app:auth-stage-trace:v1'))
  const before=calls.length
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled({timeout:INITIAL_SYNC_TIMEOUT})
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>{
    const trace=calls.slice(before)
    const archive=trace.findIndex(c=>c.path==='/rest/v1/e4_archive_completions')
    return archive>=0&&trace.slice(archive+1).some(c=>c.path==='/auth/v1/user')
  }).toBe(true)
  const trace=calls.slice(before).map(c=>c.path)
  const diagnostic=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('shopping-app:auth-stage-trace:v1')??'[]').map((r:{stage:string;code?:string;endpoint?:string})=>[r.stage,r.code,r.endpoint].filter(Boolean).join(':')))
  const evidence=JSON.stringify({trace,diagnostic})
  const registration=trace.indexOf('/rest/v1/rpc/register_account_deletion_installation')
  const archive=trace.indexOf('/rest/v1/e4_archive_completions')
  const firstPull=trace.findIndex(p=>p.endsWith('/pull_e4_account_changes')||p.endsWith('/snapshot_e4_account_changes'))
  expect(registration).toBeGreaterThan(0)
  expect(firstPull).toBeGreaterThan(registration)
  expect(trace.slice(0,registration).filter(p=>p==='/auth/v1/user'),evidence).toHaveLength(1)
  expect(trace.slice(registration+1,firstPull).filter(p=>p==='/auth/v1/user'),evidence).toHaveLength(0)
  expect(trace.slice(firstPull,archive).filter(p=>p==='/auth/v1/user'),evidence).toHaveLength(1)
  expect(trace.slice(archive+1).filter(p=>p==='/auth/v1/user'),evidence).toHaveLength(1)
  expect(trace.filter(p=>p==='/auth/v1/token')).toHaveLength(0)
  expect(trace.filter(p=>p.endsWith('/pull_e4_account_changes')||p.endsWith('/snapshot_e4_account_changes')),evidence).toHaveLength(1)

  // A real reconnect must still fetch changes even though readiness reused
  // its read. Observe the actual changed purchase, not a green indicator.
  let pulls=0
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes**`,async route=>{
    pulls++
    const after=route.request().postDataJSON().p_after
    await route.fulfill({json:after==='3'?[{event_position:'4',entity:'item',list_id:itemSyncList,
      entity_id:syncMilk,deleted:false,snapshot:{...syncSnapshot.items[0],purchased:true,version:2}}]:[]})
  })
  await fixtureOnline(page,false)
  await fixtureOnline(page,true)
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeChecked({timeout:REMOTE_UPDATE_TIMEOUT})
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  expect(pulls).toBeGreaterThan(0)
})

test('AR-9.2 renews only the expired admission after a long transfer decision',async({page})=>{
  const calls=await mockCloud(page)
  let firstSnapshotAt=-1
  await page.route(`**${fixturePath}/rest/v1/rpc/snapshot_e4_account_changes**`,route=>{
    if(firstSnapshotAt<0)firstSnapshotAt=calls.length
    return route.fulfill({json:syncSnapshot})
  })
  await page.clock.install()
  await page.goto('/shopping-app/')
  const profile=page.locator('.profile-menu-trigger')
  await profile.click()
  await page.getByLabel('Email',{exact:true}).fill(email)
  await page.getByLabel('Пароль',{exact:true}).fill(password)
  await page.getByRole('button',{name:'Войти',exact:true}).click()
  const decline=page.getByRole('button',{name:'Не синхронизировать',exact:true})
  await expect(decline).toBeVisible({timeout:AUTH_TIMEOUT})
  const before=calls.length
  expect(calls.filter(c=>c.path.endsWith('/register_account_deletion_installation'))).toHaveLength(1)
  await page.clock.runFor(15_100)
  await decline.click()
  await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>firstSnapshotAt).toBeGreaterThanOrEqual(before)
  const beforeSnapshot=calls.slice(before,firstSnapshotAt)
  expect(beforeSnapshot.filter(c=>c.path==='/auth/v1/user')).toHaveLength(1)
  expect(beforeSnapshot.filter(c=>c.path==='/auth/v1/token'||c.path.endsWith('/register_account_deletion_installation'))).toEqual([])
  await page.getByRole('button',{name:'Проверка товаров',exact:true}).click()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeEnabled({timeout:UI_TIMEOUT})
  expect(calls.filter(c=>c.path.endsWith('/register_account_deletion_installation'))).toHaveLength(1)
  expect(calls.filter(c=>c.path==='/auth/v1/token')).toHaveLength(1)
})


test('AR-10.1 cold and matching linked activation are editable offline without HTTP',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  await expect(profile.locator('[data-sync]')).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>{
    const archive=calls.findIndex(c=>c.path==='/rest/v1/e4_archive_completions')
    return archive>=0&&calls.slice(archive+1).some(c=>c.path==='/auth/v1/user')
  }).toBe(true)
  await page.addInitScript(()=>Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false}))
  const before=calls.length
  await page.reload()
  const input=page.getByLabel('Что нужно купить?',{exact:false})
  await expect(profile).toHaveAttribute('data-profile-mode','offline')
  await expect(input).toBeEnabled()
  await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeVisible()
  expect(calls.slice(before)).toEqual([])
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  // Cold local document: the controller has not initialized its SDK.
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await profile.click()
  await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','offline')
  await expect(profile).toHaveAttribute('aria-expanded','false')
  await expect(input).toBeEnabled()
  await input.fill('Сохранить без сети AR-10.1')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Сохранить без сети AR-10.1',exact:true})).toBeVisible()
  await page.clock.install()
  await page.clock.runFor(65_000)
  expect(calls.slice(before)).toEqual([])
})

test('AR-10.1 cold cached UI remains mounted during applied Pull and independent archive verification',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  const sync=profile.locator('[data-sync]')
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>{
    const archive=calls.findIndex(c=>c.path==='/rest/v1/e4_archive_completions')
    return archive>=0&&calls.slice(archive+1).some(c=>c.path==='/auth/v1/user')
  }).toBe(true)
  let pullStarted=false,postPull=false,releasePull!:()=>void,releasePost!:()=>void
  const heldPull=new Promise<void>(resolve=>{releasePull=resolve})
  const heldPost=new Promise<void>(resolve=>{releasePost=resolve})
  await page.route(`**${fixturePath}/rest/v1/rpc/pull_e4_account_changes**`,async route=>{
    pullStarted=true
    await heldPull
    await route.fallback()
  })
  await page.route(`**${fixturePath}/auth/v1/user**`,async route=>{
    if(pullStarted){postPull=true;await heldPost}
    await route.fallback()
  })
  try{
    await page.reload()
    await expect.poll(()=>pullStarted).toBe(true)
    const input=page.getByLabel('Что нужно купить?',{exact:false})
    await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeVisible()
    await expect(input).toBeDisabled()
    const original=await input.elementHandle()
    releasePull()
    await expect.poll(()=>postPull).toBe(true)
    await expect(input).toBeEnabled()
    expect(await original!.evaluate(node=>node.isConnected)).toBe(true)
    expect(await profile.getAttribute('data-profile-mode')).toBe('offline')
    releasePost()
    await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
    expect(await original!.evaluate(node=>node.isConnected)).toBe(true)
  }finally{releasePull();releasePost()}
})


test('AR-10.1 cold local activation cancels on local choice and does not revive after A-local-A',async({page})=>{
  const calls=await openItemSyncFixture(page)
  const profile=page.locator('.profile-menu-trigger')
  const sync=profile.locator('[data-sync]')
  const input=page.getByLabel('Что нужно купить?',{exact:false})
  await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
  await expect.poll(()=>{
    const archive=calls.findIndex(c=>c.path==='/rest/v1/e4_archive_completions')
    return archive>=0&&calls.slice(archive+1).some(c=>c.path==='/auth/v1/user')
  }).toBe(true)
  await profile.click()
  await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  await page.reload()
  await expect(profile).toHaveAttribute('data-profile-mode','local')
  let statuses=0,release!:()=>void
  const held=new Promise<void>(resolve=>{release=resolve})
  await page.route(`**${fixturePath}/rest/v1/rpc/account_deletion_installation_status`,async route=>{
    statuses++
    if(statuses===1)await held
    await route.fulfill({json:'active'}).catch(()=>{})
  })
  const before=calls.length
  try{
    await profile.click()
    await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()
    await expect.poll(()=>statuses).toBe(1)
    await expect(profile).toHaveAttribute('data-profile-mode','offline')
    await expect(page.getByRole('checkbox',{name:'Молоко · 1 л',exact:true})).toBeVisible()
    await expect(input).toBeDisabled()
    await fixtureOnline(page,false)
    await expect(input).toBeEnabled()
    await profile.click()
    await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click()
    await expect(profile).toHaveAttribute('data-profile-mode','local')
    await fixtureOnline(page,true)
    await profile.click()
    await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()
    await expect.poll(()=>statuses).toBeGreaterThanOrEqual(2)
    release()
    await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:INITIAL_SYNC_TIMEOUT})
    await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})
    await expect(input).toBeEnabled()
    expect(calls.slice(before).filter(c=>c.path==='/auth/v1/logout'||c.path==='/auth/v1/token')).toEqual([])
    await expect(page.getByRole('dialog',{name:'Вход в аккаунт'})).toHaveCount(0)
  }finally{release()}
})


test('AR-10.2 linked refusal, remembered preference and reset without password or hidden transfer',async({page})=>{
  const calls=await openItemSyncFixture(page,false)
  const profile=page.locator('.profile-menu-trigger'),sync=profile.locator('[data-sync]')
  const consent=page.getByRole('dialog',{name:'Синхронизация локального профиля'})
  const remember=consent.getByRole('checkbox',{name:/Больше не спрашивать/})
  const local=async()=>{await profile.click();await page.getByRole('button',{name:'Локальный профиль Мои покупки',exact:true}).click();await expect(profile).toHaveAttribute('data-profile-mode','local')}
  const linked=async()=>{await profile.click();await page.locator('.profile-option > button:first-child').filter({hasText:email}).click()}
  const settled=async()=>{await expect(profile).toHaveAttribute('data-profile-mode','cloud',{timeout:AUTH_TIMEOUT});await expect(sync).toHaveAttribute('data-sync','synced',{timeout:INITIAL_SYNC_TIMEOUT})}
  await settled();await local()
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Независимый чай AR-10.2')
  await page.getByRole('button',{name:'Добавить товар'}).click()
  await expect(page.getByRole('checkbox',{name:'Независимый чай AR-10.2',exact:true})).toBeVisible()
  const before=calls.length
  await linked()
  await expect(consent).toContainText('Мои покупки')
  await consent.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await settled();await local()
  await expect(page.getByRole('checkbox',{name:'Независимый чай AR-10.2',exact:true})).toBeVisible()
  await linked();await remember.check()
  await consent.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await settled();await local()
  await linked();await settled();await expect(consent).toHaveCount(0)
  await local();await profile.click()
  await page.getByRole('checkbox',{name:'Не спрашивать о синхронизации этого профиля'}).uncheck()
  await page.getByRole('button',{name:'Закрыть окно аккаунта'}).click()
  await linked();await expect(consent).toBeVisible()
  await fixtureOnline(page,false)
  await expect(consent).toHaveCount(0)
  await fixtureOnline(page,true);await settled()
  await expect(consent).toHaveCount(0)
  await page.reload();await settled();await expect(consent).toHaveCount(0)
  await local();await expect(page.getByRole('checkbox',{name:'Независимый чай AR-10.2',exact:true})).toBeVisible()
  // An unsuccessful Auth check must not turn a declined/unshown offer into
  // a background prompt when the existing recovery runner later succeeds.
  let authAvailable=false,attempted=false
  await page.route(`**${fixturePath}/auth/v1/user**`,async route=>{
    if(!authAvailable){attempted=true;return route.abort('failed')}
    await route.fallback()
  })
  await linked()
  await expect.poll(()=>attempted).toBe(true)
  await expect(sync).toHaveAttribute('data-sync','unavailable',{timeout:AUTH_TIMEOUT})
  await expect(consent).toHaveCount(0)
  authAvailable=true
  // No new profile selection, manual retry or artificial lifecycle event:
  // the existing bounded recovery owner must resume by itself.
  const retryFrom=calls.length
  try {
    await settled()
  } catch (cause) {
    console.log('AR-10.2 recovery diagnostic',JSON.stringify({
      paths:calls.slice(retryFrom).map(c=>c.path),
      stages:await page.evaluate(()=>JSON.parse(sessionStorage.getItem('shopping-app:auth-stage-trace:v1')??'[]').map(({stage,code,endpoint,elapsedMs,status}:{stage:string;code?:string;endpoint?:string;elapsedMs?:number;status?:number})=>({stage,code,endpoint,elapsedMs,status}))),
      mode:await profile.getAttribute('data-profile-mode'),status:await sync.getAttribute('data-sync'),
      dialogs:await page.getByRole('dialog').count()
    }))
    throw cause
  }
  await expect(consent).toHaveCount(0)
  await local();await linked();await expect(consent).toBeVisible()
  await consent.getByRole('button',{name:'Не синхронизировать',exact:true}).click()
  await settled()
  expect(calls.slice(before).filter(c=>/import_e4_profile_merge|import_sc_archive|\/auth\/v1\/token|\/auth\/v1\/logout/.test(c.path))).toEqual([])
})
