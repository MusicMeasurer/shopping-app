import { createNamedList, createDefaultList } from './quick-create-list'
import { checkStandardCardLabels } from './card-label-layout'
import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { buildRecoveryHarness } from './support/recovery-harness'

async function activeCardFullyVisible(rail: import('@playwright/test').Locator) {
  return rail.evaluate(element => {
    const selected = element.querySelector('.list-tile:has(.list-select[aria-pressed="true"])')
    if (!selected) return false
    const card=selected.getBoundingClientRect(), left=element.getBoundingClientRect().left+element.clientLeft
    return card.width>0 && card.left>=left-1 && card.right<=left+element.clientWidth+1
  })
}
async function checkRestoredRail(page: import('@playwright/test').Page, rail: import('@playwright/test').Locator, order: string[]) {
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  await expect.poll(()=>rail.locator('.list-select').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('title')))).toEqual(order)
  // Move away from the restored last active card. Neither a repeat render nor
  // archive round-trip without selection change may reveal it again.
  await rail.evaluate(node=>node.scrollTo({left:0,behavior:'instant'}))
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  await page.getByLabel('Что нужно купить?',{exact:false}).fill('Проверка положения ленты')
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await page.getByRole('button',{name:/^Архив,/}).click()
  await expect(rail).toHaveCount(0)
  await page.getByRole('button',{name:'Основные списки'}).click()
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  // Use an actual pointer at the visible part of a clipped card. Locator.click
  // auto-scrolls the element into view and cannot prove our reveal behavior.
  const clipped = await rail.evaluate(element=>{
    const bounds=element.getBoundingClientRect(), left=bounds.left+element.clientLeft,right=left+element.clientWidth
    const tile=Array.from(element.querySelectorAll<HTMLElement>('.list-tile')).find(node=>{
      const r=node.getBoundingClientRect();return r.left<right-8&&r.right>right+2&&r.left>=left-1
    })
    if(!tile)return null
    const button=tile.querySelector('button.list-select')!, rect=button.getBoundingClientRect()
    return {name:button.getAttribute('title'),x:(Math.max(rect.left,left)+Math.min(rect.right,right))/2,y:rect.top+rect.height*0.55}
  })
  if(clipped) {
    await page.mouse.click(clipped.x,clipped.y)
    await expect(rail.getByRole('button',{name:clipped.name!,exact:true})).toHaveAttribute('aria-pressed','true')
  } else {
    // At some standard geometries three whole cards fit exactly. Exercise the
    // same selection handler without Playwright's automatic scrolling.
    const next=rail.locator('.list-select').nth(order.length-2)
    await next.evaluate((button:HTMLButtonElement)=>button.click())
    await expect(next).toHaveAttribute('aria-pressed','true')
  }
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  await expect.poll(()=>rail.locator('.list-select').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('title')))).toEqual(order)
}
test('SC-1: completion archives edited quantities and retains the list', async ({ page }) => {
  await page.goto('/shopping-app/')
  await createNamedList(page, 'Для поездки')
  await expect(page.getByRole('heading', { name: 'Для поездки', exact: true })).toBeVisible()
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Вода\nХлеб')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Вода' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Хлеб' })).toBeVisible()
  await page.getByRole('button', { name: 'Изменить Вода' }).click()
  await page.getByLabel('Количество').fill('2')
  await page.getByLabel('Единица измерения').fill('л')
  await page.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByText('Вода · 2 л')).toBeVisible()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
  await expect(page.getByRole('checkbox', { name: 'Вода' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Для поездки', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Архив/ }).click()
  await expect(page.getByRole('heading', { name: 'Для поездки' })).toBeVisible()
  await expect(page.getByText('Вода — 2 л')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Для поездки', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Архив/ }).click()
  await expect(page.getByRole('heading', { name: 'Для поездки' })).toBeVisible()
})

test('E4: explicit quantities survive reload; ambiguous names remain intact', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Молоко 2 л\nМука 1,5 кг\nСахар 2')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByText('Молоко · 2 л')).toBeVisible()
  await expect(page.getByText('Мука · 1.5 кг')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Сахар 2' })).toBeVisible()
  await page.reload()
  await expect(page.getByText('Молоко · 2 л')).toBeVisible()
  await expect(page.getByText('Мука · 1.5 кг')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Сахар 2' })).toBeVisible()
})

test('SC-1: list type and merge commands are absent; two completion cycles retain the same list', async ({ page }) => {
  await page.goto('/shopping-app/')
  await createNamedList(page, 'Для ремонта')
  const card = page.getByRole('button', { name: 'Для ремонта', exact: true })
  const menu = page.getByRole('menu', { name: 'Действия со списком' })
  for (const purchase of ['Краска 2 л', 'Гвозди']) {
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await expect(menu.getByRole('menuitemradio')).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: /Объединить/ })).toHaveCount(0)
    await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
    await page.getByLabel('Что нужно купить? (можно несколько строк)').fill(purchase)
    await page.getByRole('button', { name: 'Добавить товар' }).click()
    await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
    await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
    await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
    await expect(page.getByRole('checkbox')).toHaveCount(0)
    await expect(card).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Для ремонта', exact: true })).toBeVisible()
  }
  await page.getByRole('button', { name: /Архив/ }).click()
  await expect(page.getByRole('heading', { name: 'Для ремонта', exact: true })).toHaveCount(2)
  await expect(page.getByText('Краска — 2 л')).toBeVisible()
  await expect(page.getByText('Гвозди')).toBeVisible()
})

test('E4: reorder and rename persist after reload', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('radio', { name: 'Стандартный (горизонтальная лента)', exact: true }).check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await page.getByRole('button', { name: 'Продукты', exact: true }).click()
  await page.getByRole('button', { name: 'Переместить список вправо' }).click()
  await expect(page.locator('nav .list-select').first()).toContainText('Хозяйственные покупки')
  await page.reload()
  await expect(page.locator('nav .list-select').first()).toContainText('Хозяйственные покупки')
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await page.getByRole('menuitem', { name: /Переименовать/ }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const renameInput = page.getByLabel('Название списка')
  await renameInput.focus()
  await page.getByRole('button', { name: 'Очистить название' }).tap()
  await expect(renameInput).toBeFocused()
  await expect(renameInput).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  await page.getByRole('dialog').getByLabel('Название списка').fill('Продукты на неделю')
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('heading', { name: 'Продукты на неделю' })).toBeVisible()
  // The persisted reorder differs from the original key order. Editing
  // metadata must not restore IndexedDB's key order before the next reload.
  await expect(page.locator('nav .list-select').first()).toHaveAttribute('title', 'Хозяйственные покупки')
  await expect(page.locator('nav .list-select').last()).toHaveAttribute('title', 'Продукты на неделю')
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
  await expect(page.locator('nav .list-select').first()).toHaveAttribute('title', 'Хозяйственные покупки')
  await expect(page.locator('nav .list-select').last()).toHaveAttribute('title', 'Продукты на неделю')
  await page.reload()
  await expect(page.locator('nav .list-select').first()).toHaveAttribute('title', 'Хозяйственные покупки')
  await expect(page.locator('nav .list-select').last()).toHaveAttribute('title', 'Продукты на неделю')
  await page.getByRole('button', { name: 'Продукты на неделю', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Продукты на неделю' })).toBeVisible()
})

test('E4: long names show validation and preserve text', async ({ page }) => {
  await page.goto('/shopping-app/')
  const input = page.getByLabel('Что нужно купить? (можно несколько строк)')
  await input.fill('а'.repeat(100))
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'а'.repeat(100) })).toBeVisible()
  await input.fill('б'.repeat(121))
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.locator('.field-error')).toBeVisible()
  await expect(input).toHaveValue('б'.repeat(121))
})

test('E4: menu is within viewport and card trigger has no visible circle', async ({ page }) => {
  await page.goto('/shopping-app/')
  const trigger = page.getByRole('button', { name: 'Действия со списком «Продукты»', exact: true })
  await expect(trigger).toHaveCSS('border-radius', '0px')
  await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await trigger.click()
  const menu = page.getByRole('menu', { name: 'Действия со списком' })
  await expect(menu).toBeVisible()
  const rect = await menu.boundingBox()
  if (!rect) throw new Error('Menu missing')
  const viewport = page.viewportSize()
  if (!viewport) throw new Error('Viewport missing')
  expect(rect.x).toBeGreaterThanOrEqual(0)
  expect(rect.x + rect.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(rect.y).toBeGreaterThanOrEqual(0)
  expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.height + 1)
})

test('E4: card density setting persists and leaves list data unchanged', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Крупный (горизонтальная лента)', exact: true })).toBeChecked()
  await page.getByRole('radio', { name: 'Стандартный (горизонтальная лента)', exact: true }).check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await expect(page.locator('nav .list-tile')).toHaveCount(2)
  const tile = page.getByRole('button', { name: 'Хозяйственные покупки', exact: true })
  await expect(tile.locator('.list-symbol')).toHaveCSS('font-size', '27px')
  const short = page.getByRole('button', { name: 'Продукты', exact: true })
  await checkStandardCardLabels(short, tile, [1, 2])
  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 320, height: viewport.height })
  await checkStandardCardLabels(short, tile, [1, 2])
  await page.setViewportSize(viewport)
  await page.reload()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('radio', { name: 'Крупный (горизонтальная лента)', exact: true }).check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/large/)
  await expect(tile.locator('.list-symbol')).toHaveCSS('font-size', '34.5px')
  await expect(tile.locator('.list-name')).toHaveCSS('font-size', '24px')
})

test('E4: one tap creates exactly one active permanent list and reuses the first free name', async ({ page }) => {
  await page.goto('/shopping-app/')
  await expect(page.locator('.list-create-control')).toHaveCount(1)
  await expect(page.locator('.list-select')).toHaveCount(2)
  const originalIcons = await page.locator('.list-symbol').allTextContents()
  expect(await createDefaultList(page)).toBe('Список')
  await expect(page.locator('.list-select')).toHaveCount(3)
  const firstIcon = await page.locator('.list-tile').filter({ has: page.getByRole('button', { name: 'Список', exact: true }) }).locator('.list-symbol').textContent()
  expect(originalIcons).not.toContain(firstIcon)
  expect(await createDefaultList(page)).toBe('Список (2)')
  await expect(page.locator('.list-select')).toHaveCount(4)
  await page.getByRole('button', { name: 'Переименовать список', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать список' })
  await rename.getByLabel('Название списка').fill('Список (3)')
  await rename.getByRole('button', { name: 'Сохранить' }).click()
  await expect(rename).toHaveCount(0)
  expect(await createDefaultList(page)).toBe('Список (2)')
  await expect(page.locator('.list-select')).toHaveCount(5)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Список (2)', exact: true })).toBeVisible()
  await expect(page.locator('.list-select')).toHaveCount(5)
})

test('E4: archive navigation hides the card rail and returns to the main lists', async ({ page }) => {
  await page.goto('/shopping-app/')
  await expect(page.locator('nav.lists-grid')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Основные списки' })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: /Архив,/ }).click()
  await expect(page.locator('nav.lists-grid')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Завершённые списки' })).toBeVisible()
  await page.getByRole('button', { name: 'Основные списки' }).click()
  await expect(page.locator('nav.lists-grid')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Продукты' })).toBeVisible()
})
test('SC-1: list menus have no type controls; quick completion remains accessible', async ({ page }) => {
  await page.goto('/shopping-app/')
  const menu = page.getByRole('button', { name: 'Действия со списком', exact: true })
  await menu.click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Продукты' })).toBeVisible()
  const card = page.locator('[data-list-id="household"]')
  await expect(card.getByRole('img', { name: /^(Постоянный|Разовый) список$/ })).toHaveCount(0)
  await expect(card.getByRole('img', { name: /Облачный список/ })).toHaveCount(0)
  await card.getByRole('button', { name: /Действия со списком/ }).click()
  await expect(page.getByRole('menuitemradio')).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: /Объединить/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
  await card.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await expect(page.locator('.section-heading').getByRole('img', { name: /^(Постоянный|Разовый) список$/ })).toHaveCount(0)
})
test('E4: the large list rail keeps its swipe while a swipe outside opens the archive', async ({ page }) => {
  await page.goto('/shopping-app/')
  const rail = page.getByRole('navigation', { name: 'Списки покупок' })
  await expect(rail).toHaveClass(/list-rail/)
  await expect(rail.locator('.list-select').first()).toBeVisible()
  const swipeLeft = (selector: string) => page.evaluate(selector => {
    const target = document.querySelector(selector)!
    for (const [type, x] of [['touchstart', 170], ['touchend', 60]] as const) {
      const touch = { identifier: 1, target, clientX: x, clientY: 120 }
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] })
      Object.defineProperty(event, 'changedTouches', { value: [touch] })
      target.dispatchEvent(event)
    }
  }, selector)
  await swipeLeft('nav .list-select')
  await expect(page.getByRole('button', { name: 'Основные списки' })).toHaveAttribute('aria-current', 'page')
  await swipeLeft('#list-title')
  await expect(page.getByRole('heading', { name: 'Завершённые списки' })).toBeVisible()
})

test('E4: large cards scroll beyond four lists, reveal new cards and move the selected card', async ({ page }) => {
  await page.goto('/shopping-app/')
  const rail = page.getByRole('navigation', { name: 'Списки покупок' })
  const names = ['Ремонт', 'Дача', 'Поездка', 'Праздник']
  const order = ['Продукты', 'Хозяйственные покупки']
  for (const name of names) {
    await createNamedList(page, name)
    order.push(name)
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect.poll(() => rail.locator('.list-select').evaluateAll(nodes => nodes.map(node => node.getAttribute('title')))).toEqual(order)
  }
  const cards = rail.locator('.list-select')
  await expect(cards).toHaveCount(6)
  await expect(rail.locator(':scope > :last-child').getByRole('button', { name: 'Новый список' })).toHaveCount(1)
  await expect.poll(() => rail.evaluate(rail => rail.scrollLeft)).toBeGreaterThan(0)
  const last = rail.getByRole('button', { name: 'Праздник', exact: true })
  try {
    await expect.poll(() => last.evaluate(button => {
      const item = button.getBoundingClientRect()
      const viewport = button.closest('nav')!.getBoundingClientRect()
      return item.left >= viewport.left - 1 && item.right <= viewport.right + 1
    })).toBe(true)
  } catch (error) {
    console.log('[CARD-REVEAL after rename]', JSON.stringify(await last.evaluate(button => {
      const rail = button.closest('nav')!
      const a = button.getBoundingClientRect(), b = rail.getBoundingClientRect()
      return { left: a.left-b.left, right: a.right-b.left, viewport: b.width,
        scrollLeft: rail.scrollLeft, scrollWidth: rail.scrollWidth, clientWidth: rail.clientWidth,
        active: button.getAttribute('aria-pressed') === 'true',
        focusInRail: rail.contains(document.activeElement) }
    })))
    throw error
  }
  await expect(rail.getByRole('button', { name: 'Переместить список вправо' })).toBeDisabled()
  await rail.getByRole('button', { name: 'Переместить список влево' }).click()
  await expect(cards.nth(4)).toHaveText(/Праздник/)
  await expect(cards.nth(5)).toHaveText(/Поездка/)
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await expect(cards.nth(4)).toHaveText(/Праздник/)
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  await rail.getByRole('button', { name: 'Переместить список вправо' }).click()
  await expect(cards.nth(5)).toHaveText(/Праздник/)
  await page.reload()
  await expect(last).toHaveAttribute('aria-pressed','true')
  await checkRestoredRail(page,rail,order)
})

test('E4: card and content sizing are independent', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('radio', { name: /Стандартный \(горизонтальная лента\)/ }).check()
  await page.locator('input[name="content-size"][type="radio"]').last().check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await expect(page.locator('main')).toHaveClass(/content-large/)
  await page.reload()
  await expect(page.locator('nav.lists-grid')).toHaveClass(/standard/)
  await expect(page.locator('main')).toHaveClass(/content-large/)
})
test('E4: empty list cannot be archived from quick action', async ({ page }) => {
  await page.goto('/shopping-app/')
  page.once('dialog', dialog => { expect(dialog.type()).toBe('alert'); expect(dialog.message()).toContain('Список пуст'); void dialog.accept() })
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: /Архив,/ }).click()
  await expect(page.getByText('Архив пока пуст.')).toBeVisible()
})


test('E4 acceptance: editing preserves purchase state and optional fields can be cleared', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Молоко 2 л')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await page.getByRole('checkbox', { name: 'Молоко' }).click()
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeChecked()
  await page.getByRole('button', { name: 'Изменить Молоко' }).click()
  await page.getByLabel('Название', { exact: true }).fill('Кефир')
  await page.getByLabel('Количество').fill('')
  const unit = page.getByLabel('Единица измерения')
  await expect(unit).toHaveAttribute('autocapitalize', 'none')
  await unit.fill('')
  await page.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('checkbox', { name: 'Кефир' })).toBeChecked()
  await expect(page.getByText('Кефир · 2 л')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('checkbox', { name: 'Кефир' })).toBeChecked()
  await page.getByRole('button', { name: 'Изменить Кефир' }).click()
  await expect(page.getByLabel('Количество')).toHaveValue('')
  await expect(page.getByLabel('Единица измерения')).toHaveValue('')
})

test('E4 acceptance: deleting active list preserves its completed archive history', async ({ page }) => {
  await page.goto('/shopping-app/')
  await createNamedList(page, 'Список для удаления')
  await expect(page.getByRole('heading', { name: 'Список для удаления', exact: true })).toBeVisible()
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Кофе 2 уп')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
  await expect(page.getByRole('checkbox', { name: 'Кофе' })).toHaveCount(0)
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Сахар')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await page.getByRole('menuitem', { name: /Удалить список/ }).click()
  await expect(page.getByRole('button', { name: 'Список для удаления', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: /Архив,/ }).click()
  await expect(page.getByRole('heading', { name: 'Список для удаления' })).toBeVisible()
  await expect(page.getByText('Кофе — 2 уп')).toBeVisible()
  await expect(page.getByText('Сахар')).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: /Архив,/ }).click()
  await expect(page.getByRole('heading', { name: 'Список для удаления' })).toBeVisible()
  const search = page.getByRole('searchbox', { name: 'Поиск в истории покупок' })
  await search.fill(' КОФЕ ')
  await expect(page.getByRole('heading', { name: 'Список для удаления' })).toBeVisible()
  await expect(page.getByText('Кофе — 2 уп')).toBeVisible()
  await search.fill('Сахар')
  await expect(page.getByText('Покупки не найдены.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Список для удаления' })).toHaveCount(0)
  await search.clear()
  await expect(page.getByText('Кофе — 2 уп')).toBeVisible()
})

test('E4: local deletion warns only when purchases are marked', async ({ page }) => {
  await page.goto('/shopping-app/')
  const create = async (name: string) => {
    await createNamedList(page, name)
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  }
  const remove = async () => {
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    await page.getByRole('menuitem', { name: /Удалить список/ }).click()
  }
  await create('Пустой тестовый список')
  const emptyConfirmation = page.waitForEvent('dialog').then(async dialog => {
    expect(dialog.message()).toBe('Удалить пустой список?')
    await dialog.accept()
  })
  await remove()
  await emptyConfirmation
  await expect(page.getByRole('button', { name: 'Пустой тестовый список', exact: true })).toHaveCount(0)

  await create('Тест отмеченных покупок')
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Чай\nХлеб')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const tea = page.getByRole('checkbox', { name: 'Чай' })
  await expect(tea).toBeVisible()
  await page.waitForTimeout(2500)
  await tea.click()
  await expect(tea).toBeChecked()
  await remove()
  const warning = page.getByRole('dialog', { name: 'Удалить список?' })
  await expect(warning.getByText(/без записи в архив/)).toBeVisible()
  await warning.getByRole('button', { name: 'Отмена' }).click()
  await expect(tea).toBeChecked()
  await remove()
  page.once('dialog', dialog => void dialog.accept())
  await warning.getByRole('button', { name: 'Завершить отмеченные' }).click()
  await expect(tea).toHaveCount(0)
  await page.getByRole('button', { name: /Архив,/ }).click()
  const archive = page.getByRole('region', { name: 'Архив покупок' })
  await expect(archive.getByText('Чай', { exact: true })).toBeVisible()
  await expect(archive.getByText('Хлеб', { exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: 'Основные списки' }).click()
  await page.getByRole('button', { name: 'Тест отмеченных покупок', exact: true }).click()
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Сок')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const juice = page.getByRole('checkbox', { name: 'Сок' })
  await expect(juice).toBeVisible()
  await page.waitForTimeout(2500)
  await juice.click()
  await expect(juice).toBeChecked()
  await remove()
  await warning.getByRole('button', { name: 'Удалить', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Тест отмеченных покупок', exact: true })).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: /Архив,/ }).click()
  await expect(archive.getByText('Чай', { exact: true })).toBeVisible()
  await expect(archive.getByText('Сок', { exact: true })).toHaveCount(0)
})

test('E4: dismissing overlays preserves the selected list and saved values', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Губки')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const edit = page.getByRole('button', { name: 'Изменить Губки' })
  await edit.click()
  const editor = page.getByRole('dialog', { name: 'Редактирование товара' })
  await editor.getByLabel('Название').fill('Черновик')
  await editor.getByRole('button', { name: 'Отмена' }).click()
  await expect(editor).toHaveCount(0)
  await expect(edit).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Хозяйственные покупки' })).toBeVisible()

  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Настройки приложения' })
  await settings.getByRole('radio', { name: 'Стандартный (горизонтальная лента)', exact: true }).check()
  await settings.getByRole('button', { name: 'Отмена' }).click()
  await expect(settings).toHaveCount(0)
  await expect(page.locator('nav.lists-grid')).toHaveClass(/large/)
  await expect(page.getByRole('heading', { name: 'Хозяйственные покупки' })).toBeVisible()
})

test('E4: an inactive card menu renames only its own list and header actions stay aligned', async ({ page }) => {
  await page.goto('/shopping-app/')
  await expect(page.getByRole('heading', { name: 'Надо купить' })).toBeVisible()
  await expect(page.getByPlaceholder('Добавьте покупку')).toBeVisible()
  const toolbar = page.locator('.list-toolbar')
  const before = await toolbar.boundingBox()
  expect(before).not.toBeNull()
  await page.getByRole('button', { name: 'Действия со списком «Хозяйственные покупки»', exact: true }).click()
  await page.getByRole('menuitem', { name: /Переименовать/ }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать список' })
  await expect(rename.getByLabel('Название списка')).toHaveValue('Хозяйственные покупки')
  const longName = 'Хозяйственные покупки для всей семьи на следующую неделю'
  await rename.getByLabel('Название списка').fill(longName)
  await rename.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('heading', { name: 'Продукты', exact: true })).toBeVisible()
  const card = page.getByRole('button', { name: longName, exact: true })
  const geometry = await card.evaluate(button => {
    const label = button.querySelector<HTMLElement>('.list-name')!
    const slot = button.querySelector<HTMLElement>('.list-name-wrap')!
    const style = getComputedStyle(label)
    const linesHeight = Number.parseFloat(style.lineHeight) * 2
    const labelBounds = label.getBoundingClientRect()
    const slotBounds = slot.getBoundingClientRect()
    return {
      font: style.fontSize,
      twoLines: Math.abs(labelBounds.height - linesHeight) < 1,
      insideSlot: labelBounds.top >= slotBounds.top && labelBounds.bottom <= slotBounds.bottom,
    }
  })
  expect(geometry).toEqual({ font: '24px', twoLines: true, insideSlot: true })
  await card.click()
  const after = await toolbar.boundingBox()
  expect(after?.x).toBeCloseTo(before!.x, 0)
  expect(after?.y).toBeCloseTo(before!.y, 0)
  await expect(page.locator('nav.list-rail > :last-child').getByRole('button', { name: 'Новый список' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Новый список' })).toBeVisible()
})

test('E4: list symbol is chosen at creation and saved from all edit entry points', async ({ page }) => {
  await page.goto('/shopping-app/')
  const select = (label: string) => page.getByRole('dialog').getByRole('button', { name: label, exact: true })
  await createNamedList(page, 'Уход', 'permanent', 'Флакон')

  const symbol = page.locator('.list-tile').filter({ has: page.getByRole('button', { name: 'Уход', exact: true }) }).locator('.list-symbol')
  await expect(symbol).toHaveText('🧴')
  await page.getByRole('button', { name: 'Переименовать список', exact: true }).click()
  await expect(select('Флакон')).toHaveAttribute('aria-pressed', 'true')
  await select('Растение').click()
  await select('Сохранить').click()
  await expect(symbol).toHaveText('🪴')

  for (const [menu, choice, expected] of [
    ['Действия со списком «Уход»', 'Лапы', '🐾'],
    ['Действия со списком', 'Лекарства', '💊'],
  ]) {
    await page.getByRole('button', { name: menu, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Изменить пиктограмму' }).click()
    await select(choice).click()
    await select('Сохранить').click()
    await expect(symbol).toHaveText(expected)
  }
  await page.getByRole('button', { name: 'Переименовать список', exact: true }).click()
  await select('Рюкзак').click()
  await select('Отмена').click()
  await expect(symbol).toHaveText('💊')
  await page.reload()
  await expect(symbol).toHaveText('💊')
})

test('E4: identical list menus and completion through the open list', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Губки')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Губки' })).toBeVisible()
  await page.getByRole('button', { name: 'Продукты', exact: true }).click()
  const title = page.getByRole('heading', { name: 'Продукты', exact: true })
  const pencil = page.getByRole('button', { name: 'Переименовать список', exact: true })
  const right = await title.evaluate(node => {
    const range = document.createRange()
    range.selectNodeContents(node)
    return Math.max(...Array.from(range.getClientRects(), rect => rect.right))
  })
  expect((await pencil.boundingBox())!.x).toBeGreaterThanOrEqual(right - 1)
  const listMenu = page.getByRole('menu', { name: 'Действия со списком' })
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await expect(listMenu).toBeVisible()
  const commands = await listMenu.locator('[role=menuitem], [role=menuitemradio]').allTextContents()
  expect(commands.some(command => command.includes('Завершить список'))).toBe(false)
  await page.getByRole('button', { name: 'Закрыть меню' }).click({position:{x:4,y:4}})
  await page.getByRole('button', { name: 'Действия со списком «Продукты»', exact: true }).click()
  await expect(listMenu).toBeVisible()
  expect(await listMenu.locator('[role=menuitem], [role=menuitemradio]').allTextContents()).toEqual(commands)
  await page.getByRole('button', { name: 'Закрыть меню' }).click({position:{x:4,y:4}})
  await page.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
  await expect(page.getByRole('heading', { name: 'Хозяйственные покупки', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(page.getByText('Губки', { exact: true })).toBeVisible()
})

test('E4: a saved deletion conflict marks the list and opens directly from the affected item', async ({ page }) => {
  await page.goto('/shopping-app/')
  await expect(page.getByRole('heading', { name: 'Продукты' })).toBeVisible()
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('shopping-app')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const accountId = crypto.randomUUID()
    const profileId = crypto.randomUUID()
    const remoteListId = crypto.randomUUID()
    const operationId = crypto.randomUUID()
    const item = { id: crypto.randomUUID(), listId: 'groceries', name: 'Молоко с конфликтом', createdAt: Date.now(), purchased: false, quantity: 2, unit: 'л' }
    const key = (id: string) => JSON.stringify([accountId, id])
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['localProfileRegistry', 'accountListMappings', 'accountOperations'], 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        const profileStore = tx.objectStore('localProfileRegistry')
        const registryRequest = profileStore.get('device')
        registryRequest.onsuccess = () => {
          const record = registryRequest.result
          record.registry.profiles.push({ id: profileId, cloudAccountId: accountId, createdAt: Date.now() })
          record.registry.activeProfileId = profileId
          profileStore.put(record)
        }
        tx.objectStore('accountListMappings').put({ key: key('groceries'), accountId, localListId: 'groceries', remoteListId,
          metadata: { name: 'Продукты с конфликтом', kind: 'permanent', position: 0 },
        })
        tx.objectStore('accountOperations').put({ key: key(operationId), accountId, operation: {
          operationId, kind: 'cloud-delete', localListId: 'groceries', remoteListId, itemId: item.id, expectedVersion: 1,
        }, conflict: { operationId, localListId: 'groceries', remoteListId, item, deleted: 'local', remoteVersion: 2 } })
      })
    } finally { db.close() }
  })
  await page.reload()
  const navigation = page.getByRole('navigation', { name: 'Списки покупок' })
  const indicator = navigation.getByRole('button', { name: 'Конфликт синхронизации — Продукты с конфликтом', exact: true })
  await expect(indicator).toBeVisible()
  const dialog = page.getByRole('dialog', { name: 'Синхронизация', exact: true })
  await indicator.click()
  await expect(dialog).toContainText('2 л')
  await dialog.getByRole('button', { name:'Закрыть синхронизацию' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(indicator).toBeVisible()
  const conflictedCard = navigation.getByRole('button', { name: 'Продукты с конфликтом', exact: true })
  // The centered error button has a distinct action; tap the list pictogram to select the card.
  await conflictedCard.locator('.list-symbol').click()
  await expect(conflictedCard).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toHaveCount(0)
  await expect(indicator).toBeVisible()
  const openIndicator = page.locator('.open-list-sync[data-sync-state="conflict"]')
  await expect(openIndicator).toBeVisible()
  await openIndicator.click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name:'Закрыть синхронизацию' }).click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: /Молоко с конфликтом.*Удалён здесь/ }).click()
  await expect(dialog).toContainText('2 л')
  await expect(dialog.getByRole('button', { name: 'Сохранить товар с правкой' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Подтвердить удаление' })).toBeDisabled()
  await dialog.getByRole('button', { name:'Закрыть синхронизацию' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(indicator).toBeVisible()
  await page.locator('.profile-menu-trigger').click()
  await page.getByRole('button',{name:/^Синхронизация(?: \(\d+\))?$/}).click()
  const workspace=page.getByRole('dialog',{name:'Синхронизация',exact:true})
  await expect(workspace.getByRole('group',{name:'Конфликты',exact:true})).toBeVisible()
  await expect(workspace.getByText('Молоко с конфликтом',{exact:true})).toBeVisible()
  await expect(workspace.getByRole('button',{name:'Сохранить товар с правкой'})).toBeDisabled()
  await workspace.getByRole('button',{name:'Закрыть синхронизацию'}).click()
  await expect(workspace).toHaveCount(0)
  await expect(page.locator('.profile-menu-trigger')).toHaveAttribute('aria-expanded','false')
  await expect(indicator).toBeVisible()
})

test('E4: hides adding items until a list exists and offers piece and pack units', async ({ page }) => {
  await page.goto('/shopping-app/')
  for (const list of ['Продукты', 'Хозяйственные покупки']) {
    await page.getByRole('button', { name: list, exact: true }).click()
    await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
    page.once('dialog', dialog => void dialog.accept())
    await page.getByRole('menuitem', { name: /Удалить список/ }).click()
    await expect(page.getByRole('button', { name: list, exact: true })).toHaveCount(0)
  }
  await expect(page.getByText('Чтобы добавить товары, создайте список.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Добавить товар' })).toHaveCount(0)
  await expect(page.getByPlaceholder('Добавьте покупку')).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('Чтобы добавить товары, создайте список.')).toBeVisible()
  await createNamedList(page, 'Приёмка')
  await page.getByPlaceholder('Добавьте покупку').fill('Чай 2 шт.')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Чай · 2 шт.' })).toBeVisible()
  await page.getByRole('button', { name: 'Изменить Чай' }).click()
  const dialog = page.getByRole('dialog', { name: 'Редактирование товара' })
  await expect(dialog.getByRole('heading', { name: 'Изменить товар' })).toBeFocused()
  await expect(dialog.getByLabel('Название')).toHaveAttribute('autocomplete', 'off')
  await expect(page.getByPlaceholder('Добавьте покупку')).toHaveAttribute('autocomplete', 'off')
  await expect(dialog.getByRole('button', { name: 'шт.', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.evaluate(() => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {height:{configurable:true,value:270},offsetTop:{configurable:true,value:54}})
    viewport.dispatchEvent(new Event('resize'))
  })
  await expect.poll(async () => Math.round((await dialog.boundingBox())?.y ?? 0)).toBe(66)
  await expect.poll(async () => Math.round((await dialog.boundingBox())?.height ?? 0)).toBeLessThanOrEqual(246)
  const quantity = dialog.getByLabel('Количество', {exact:true})
  await quantity.fill('5')
  await expect(quantity).toBeFocused()
  await quantity.fill('2')
  await expect(dialog.getByRole('button', {name:'Сохранить',exact:true})).toBeInViewport()
  await expect(dialog.getByRole('button', {name:'Отмена',exact:true})).toBeInViewport()
  await dialog.getByRole('button', { name: 'уп.', exact: true }).click()
  await dialog.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('checkbox', { name: 'Чай · 2 уп.' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('checkbox', { name: 'Чай · 2 уп.' })).toBeVisible()
})

test('iPhone WebKit: common modal freezes and restores a scrolled workspace across viewport and focus changes', async ({ page }) => {
  await page.goto('/shopping-app/')
  const input = page.getByPlaceholder('Добавьте покупку')
  await input.fill(Array.from({ length: 24 }, (_, i) => 'Покупка ' + (i + 1)).join('\n'))
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const rows = page.locator('li[data-item-id]')
  await expect(rows).toHaveCount(24)
  const edit = rows.last().getByRole('button', { name: /^Изменить / })
  await edit.scrollIntoViewIfNeeded()
  const background = page.locator('main.shopping-e4 > header')
  const baseline = await background.evaluate(node => ({ y: window.scrollY, top: node.getBoundingClientRect().top }))
  expect(baseline.y).toBeGreaterThan(0)
  await edit.click()
  const dialog = page.getByRole('dialog', { name: 'Редактирование товара' })
  const backgroundTop = () => background.evaluate(node => node.getBoundingClientRect().top - (window.visualViewport?.offsetTop ?? 0))
  const checkBackground = () => expect.poll(async () => Math.abs(await backgroundTop() - baseline.top)).toBeLessThan(3)
  await checkBackground()
  const viewport = async (height: number, offsetTop: number, event: 'resize' | 'scroll') => {
    await page.evaluate(({ height, offsetTop, event }) => {
      const visible = window.visualViewport!
      Object.defineProperties(visible, { height: { configurable: true, value: height }, offsetTop: { configurable: true, value: offsetTop } })
      visible.dispatchEvent(new Event(event))
    }, { height, offsetTop, event })
  }
  await dialog.getByLabel('Название').fill('Несохранённая правка')
  await viewport(270, 54, 'resize')
  await expect.poll(async () => Math.round((await dialog.boundingBox())?.y ?? 0)).toBe(66)
  await checkBackground()
  await dialog.getByLabel('Количество', { exact: true }).fill('5')
  await expect(dialog.getByLabel('Количество', { exact: true })).toBeFocused()
  await viewport(270, 80, 'scroll')
  await expect.poll(async () => Math.round((await dialog.boundingBox())?.y ?? 0)).toBe(92)
  await checkBackground()
  await dialog.getByRole('button', { name: 'уп.', exact: true }).click()
  await expect(dialog.getByLabel('Единица измерения')).toHaveValue('уп.')
  await expect(dialog.getByLabel('Название')).toHaveValue('Несохранённая правка')
  await expect(dialog.getByLabel('Количество', { exact: true })).toHaveValue('5')
  await expect(dialog.getByRole('button', { name: 'Отмена', exact: true })).toBeInViewport()
  await viewport(await page.evaluate(() => window.innerHeight), 0, 'resize')
  await checkBackground()
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-scroll-locked', '')
  await expect.poll(async () => Math.abs(await page.evaluate(() => window.scrollY) - baseline.y)).toBeLessThan(3)
  await checkBackground()
  await expect(page.getByRole('checkbox', { name: 'Несохранённая правка' })).toHaveCount(0)
})

test('iPhone WebKit: editor motion is opt-in, exit is inert and reduced motion closes immediately', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByPlaceholder('Добавьте покупку').fill('Чай 2 шт.')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  const edit = page.getByRole('button', { name: 'Изменить Чай', exact: true })
  const panel = page.locator('dialog.workspace-motion')
  const editor = page.getByRole('dialog', { name: 'Редактирование товара' })
  await edit.click()
  await expect(editor).toBeVisible()
  await expect(panel).toHaveCSS('animation-name', 'workspace-motion-enter')
  await expect(editor.getByRole('heading', { name: 'Изменить товар' })).toBeFocused()
  await expect(editor.getByRole('button', { name: 'Отмена', exact: true })).toHaveCSS('transition-duration', '0.09s')
  await editor.getByLabel('Название').fill('Отменённая правка')
  // Observe the actual native close before the short decorative exit can end.
  const exit = await panel.evaluate((node: HTMLDialogElement) => new Promise<{
    inert: boolean; hidden: string | null; pointerEvents: string; unlocked: boolean; animation: string
  }>((resolve, reject) => {
    const timeout = window.setTimeout(() => { observer.disconnect(); reject(new Error('Native dialog did not close')) }, 2000)
    const observer = new MutationObserver(() => {
      if (node.open) return
      observer.disconnect()
      window.clearTimeout(timeout)
      const style = getComputedStyle(node)
      resolve({ inert: node.inert, hidden: node.getAttribute('aria-hidden'), pointerEvents: style.pointerEvents,
        unlocked: !document.documentElement.hasAttribute('data-workspace-scroll-locked'), animation: style.animationName })
    })
    observer.observe(node, { attributes: true, attributeFilter: ['open'] })
    Array.from(node.querySelectorAll('button')).find(button => button.textContent === 'Отмена')!.click()
  }))
  expect(exit).toEqual({ inert: true, hidden: 'true', pointerEvents: 'none', unlocked: true, animation: 'workspace-motion-exit' })
  await expect(editor).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: 'Чай · 2 шт.' })).toBeVisible()
  await expect(panel).not.toHaveAttribute('data-motion-exit', '')
  await expect(panel.getByLabel('Название')).toHaveCount(0)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await edit.click()
  await expect(editor).toBeVisible()
  await expect(panel).toHaveCSS('animation-name', 'none')
  await expect(editor.getByRole('button', { name: 'Отмена', exact: true })).toHaveCSS('transition-duration', '0s')
  await editor.getByLabel('Количество', { exact: true }).fill('3')
  await editor.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(editor).toHaveCount(0)
  await expect(panel).not.toHaveAttribute('data-motion-exit', '')
  await expect(page.getByRole('checkbox', { name: 'Чай · 3 шт.' })).toBeVisible()
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Настройки приложения' })
  await expect(settings).toBeVisible()
  await expect(settings).not.toHaveClass(/workspace-motion/)
  await settings.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(settings).toHaveCount(0)
})

test('iPhone: one name per list and per batch, with independent list sorting', async ({ page }) => {
  await page.goto('/shopping-app/')
  const input = page.getByLabel('Что нужно купить?')
  const add = page.getByRole('button', { name: 'Добавить товар' })
  const sort = page.getByLabel('Сортировка')
  const names = () => page.locator('.item span').allTextContents()

  await input.fill('Мясо 2 кг\nМука 1 кг\nФасоль 1 уп.\nЯйца 10 шт.\nМорковь 5 шт.\n МУКА 3 кг')
  await add.click()
  await expect(page.getByRole('status').filter({ hasText: 'Пропущены товары' })).toContainText('МУКА')
  expect(await names()).toEqual(['Мясо · 2 кг', 'Мука · 1 кг', 'Фасоль · 1 уп.', 'Яйца · 10 шт.', 'Морковь · 5 шт.'])
  await sort.selectOption('quantity-asc')
  expect(await names()).toEqual(['Мука · 1 кг', 'Мясо · 2 кг', 'Фасоль · 1 уп.', 'Морковь · 5 шт.', 'Яйца · 10 шт.'])
  await sort.selectOption('quantity-desc')
  expect(await names()).toEqual(['Мясо · 2 кг', 'Мука · 1 кг', 'Фасоль · 1 уп.', 'Яйца · 10 шт.', 'Морковь · 5 шт.'])

  const flour = page.getByRole('checkbox', { name: 'Мука · 1 кг' })
  await flour.click()
  await expect(flour).toBeChecked()
  await input.fill('мука 7 кг')
  await add.click()
  await expect(page.getByText('В списке уже есть: мука.')).toBeVisible()
  await page.getByRole('button', { name: 'Изменить Мясо' }).click()
  const editor = page.getByRole('dialog', { name: 'Редактирование товара' })
  await editor.getByLabel('Название').fill('  МУКА  ')
  await editor.getByRole('button', { name: 'Сохранить' }).click()
  await expect(editor.getByRole('alert')).toContainText('Товар с таким названием уже есть в списке.')
  await editor.getByRole('button', { name: 'Отмена' }).click()

  await page.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await expect(sort).toHaveCount(0)
  await input.fill('Мука\nМоющее  средство')
  await add.click()
  await expect(page.getByRole('checkbox', { name: 'Мука' })).toBeVisible()
  await input.fill('моющее средство')
  await add.click()
  await expect(page.getByText('В списке уже есть: моющее средство.')).toBeVisible()
  await page.getByRole('button', { name: 'Продукты', exact: true }).click()
  await expect(sort).toHaveValue('quantity-desc')
  await page.reload()
  await expect(sort).toHaveValue('quantity-desc')
})

test('iPhone: persistent duplicate conflicts can be deferred and resolved one item at a time', async ({ page }) => {
  await page.goto('/shopping-app/')
  const input = page.getByLabel('Что нужно купить?')
  await input.fill('Молоко 2 л')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Молоко · 2 л' })).toBeVisible()

  // An older version could persist equal names in the same profile.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('shopping-app')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const tx = database.transaction('profileItems', 'readwrite')
      const store = tx.objectStore('profileItems')
      const read = store.getAll()
      read.onsuccess = () => {
        const { profileId, record } = read.result.find(row => row.record.name === 'Молоко')
        for (const quantity of [1, 3]) {
          const id = crypto.randomUUID()
          store.add({ key: JSON.stringify([profileId, id]), profileId, record: {
            ...record, id, name: 'МОЛОКО', quantity, unit: 'уп.', purchased: true,
          } })
        }
      }
      tx.oncomplete = () => { database.close(); resolve() }
      tx.onabort = () => { database.close(); reject(tx.error) }
    }
  }))
  await page.reload()
  const marker = page.getByRole('img', { name: 'Совпадение названий товаров' })
  await expect(marker).toBeVisible()
  const conflict = page.getByRole('list', { name: 'Совпадения названий' }).getByRole('button')
  await conflict.click()
  const dialog = page.getByRole('dialog', { name: 'Совпадение названий' })
  await expect(dialog.getByText('Куплено', { exact: false }).first()).toBeVisible()
  await dialog.getByRole('button', { name: 'Позже' }).click()
  await input.fill('Хлеб')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Хлеб' })).toBeVisible()

  await conflict.click()
  await dialog.getByRole('region', { name: /^Позиция/ }).filter({ hasText: 'уп. · Куплено' })
    .first().getByRole('button', { name: 'Переименовать' }).click()
  await dialog.getByLabel('Новое название').fill('Сливки')
  await dialog.getByRole('button', { name: 'Сохранить название' }).click()
  await expect(page.getByRole('checkbox', { name: 'Сливки', exact: false })).toBeVisible()
  await expect(marker).toBeVisible()

  await conflict.click()
  const milk = dialog.getByRole('region', { name: /^Позиция/ }).filter({ hasText: '2 л · Не куплено' })
  await milk.getByRole('button', { name: 'Оставить эту позицию' }).click()
  await expect(marker).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('checkbox', { name: 'Молоко · 2 л' })).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Хлеб' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Сливки', exact: false })).toBeVisible()
})

test('E4: the standard rail scrolls and each local profile keeps its own card style', async ({ page }) => {
  await page.goto('/shopping-app/')
  const rail = page.getByRole('navigation', { name: 'Списки покупок' })
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('radio', { name: 'Стандартный (горизонтальная лента)', exact: true }).check()
  await page.getByRole('dialog', { name: 'Настройки приложения' }).getByRole('button', { name: 'Сохранить' }).click()
  await expect(rail).toHaveClass(/standard.*list-rail/)
  const order = ['Продукты', 'Хозяйственные покупки']
  for (const name of ['Третья карточка', 'Четвёртая карточка', 'Пятая карточка']) {
    await createNamedList(page, name)
    order.push(name)
    await expect(rail.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => rail.locator('.list-select').evaluateAll(nodes => nodes.map(node => node.getAttribute('title')))).toEqual(order)
  }
  await expect.poll(() => rail.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0)
  await expect.poll(() => rail.evaluate(element => element.scrollLeft)).toBeGreaterThan(0)
  await expect(rail.locator(':scope > :last-child')).toHaveClass(/rail-create/)

  const profileMenu = page.locator('.profile-menu-trigger')
  await profileMenu.click()
  await page.getByRole('button', { name: 'Добавить профиль' }).click()
  await page.getByRole('dialog', { name: 'Имя локального профиля' }).getByRole('button', { name: 'Отмена' }).click()
  await expect(profileMenu).toContainText('Локальный профиль 2')
  await expect(rail).toHaveClass(/large.*list-rail/)
  await page.reload()
  await expect(rail).toHaveClass(/large.*list-rail/)
  await profileMenu.click()
  await page.getByRole('group', { name: 'Локальные профили' }).getByRole('button', { name: /Мои покупки/ }).first().click()
  await expect(rail).toHaveClass(/standard.*list-rail/)
  await expect(rail.getByRole('button', { name: 'Пятая карточка', exact: true })).toHaveAttribute('aria-pressed','true')
  await checkRestoredRail(page,rail,order)
})

test('SC-1: local lists remain independent and have no merge command', async ({ page }) => {
  await page.goto('/shopping-app/')
  const add = async (name: string) => {
    await page.getByLabel('Что нужно купить?', { exact: false }).fill(name)
    await page.getByRole('button', { name: 'Добавить товар' }).click()
  }
  await add('Молоко 2 л\nЯйца')
  await page.getByRole('button', { name: 'Хозяйственные покупки', exact: true }).click()
  await add('Молоко 1 л')
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: /Объединить/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть меню', exact: true }).click({ position: { x: 4, y: 4 } })
  await expect(page.getByRole('checkbox', { name: /Молоко.*1 л/ })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Хозяйственные покупки', exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /Молоко.*1 л/ })).toBeVisible()
  await page.getByRole('button', { name: 'Продукты', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: /Молоко.*2 л/ })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Яйца', exact: true })).toBeVisible()
})

test('creates a list and queues and cancels completion in a signed-out account copy after restart', async ({ page }) => {
  await page.goto('/shopping-app/')
  await expect(page.getByRole('heading', { name: 'Продукты' })).toBeVisible()
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('shopping-app')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['localProfileRegistry', 'accountListMappings', 'accountItems'], 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        const profiles = tx.objectStore('localProfileRegistry')
        const request = profiles.get('device')
        request.onsuccess = () => {
          const record = request.result
          const id = crypto.randomUUID()
          const accountId = crypto.randomUUID()
          record.registry.profiles.push({ id, cloudAccountId: accountId, login: 'offline@example.test', createdAt: Date.now() })
          const localListId = crypto.randomUUID()
          tx.objectStore('accountListMappings').put({
            key: JSON.stringify([accountId, localListId]), accountId, localListId, remoteListId: crypto.randomUUID(),
            metadata: { name: 'Существующий список', kind: 'permanent', position: 0 },
          })
          for (const [name, purchased] of [['Сыр', true], ['Молоко', false]] as const) {
            const item = { id: crypto.randomUUID(), listId: localListId, name, purchased, createdAt: Date.now() }
            tx.objectStore('accountItems').put({ key: JSON.stringify([accountId, item.id]), accountId, item })
          }
          record.registry.activeProfileId = id
          profiles.put(record)
        }
      })
    } finally { db.close() }
  })
  await page.reload()
  await createNamedList(page, 'На выходные')
  await expect(page.getByRole('heading', { name: 'На выходные', exact: true })).toBeVisible()
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Чай')
  await page.getByRole('button', { name: 'Добавить товар' }).click()
  await expect(page.getByRole('checkbox', { name: 'Чай' })).toBeVisible()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menu', { name: 'Завершение' }).getByRole('menuitem', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('button', { name: 'Завершить: всё куплено' }).click()
  const card = page.getByRole('button', { name: 'На выходные', exact: true })
  const archive = page.getByRole('region', { name: 'Архив покупок' })
  await expect(card).toBeVisible()
  await page.locator('.profile-menu-trigger').click()
  await page.getByRole('button',{name:/^Синхронизация \([1-9]\d*\)$/}).click()
  const sync = page.getByRole('dialog',{name:'Синхронизация',exact:true})
  const completion = sync.getByRole('button',{name:/Завершение списка.*На выходные/})
  await expect(completion).toBeVisible()
  if(await completion.getAttribute('aria-expanded')!=='true') await completion.click()
  const completionRow = completion.locator('..')
  await expect(completionRow.getByText('Чай',{exact:true})).toBeVisible()
  await expect(completionRow.getByRole('button',{name:'Отменить операцию',exact:true})).toBeEnabled()
  await sync.getByRole('button',{name:'Закрыть синхронизацию',exact:true}).click()
  await expect(sync).toHaveCount(0)
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  const settings = page.getByRole('dialog',{name:'Настройки приложения'})
  const visibility = settings.getByRole('checkbox',{name:/Отображать удаляемые/})
  await expect(visibility).not.toBeChecked()
  await visibility.check()
  await settings.getByRole('button',{name:'Сохранить',exact:true}).click()
  await expect(card).toBeVisible()
  await card.locator('.list-name').click()
  await expect(page.getByRole('img',{name:'Завершение списка ожидает подтверждения'}).first()).toBeVisible()
  await expect(page.getByLabel('Что нужно купить?',{exact:false})).toBeDisabled()
  await page.reload()
  await expect(card).toBeVisible()
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await expect(visibility).toBeChecked()
  await visibility.uncheck()
  await settings.getByRole('button',{name:'Сохранить',exact:true}).click()
  await expect(card).toBeVisible()
  await expect(page.getByText(/ожидает синхронизации/i)).toHaveCount(0)
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(archive.getByText('Чай', { exact: true })).toBeVisible()
  await expect(archive.getByText('Ожидает синхронизации', { exact: true })).toBeVisible()
  await page.reload()
  await expect(archive.getByText('Чай', { exact: true })).toBeVisible()
  await expect(archive.getByText('Ожидает синхронизации', { exact: true })).toBeVisible()
  await archive.getByRole('button', { name: 'Отменить операцию' }).click()
  await expect(archive.getByText('Чай', { exact: true })).toHaveCount(0)
  await expect(archive.getByText('Архив ещё не сохранён на этом устройстве.', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Основные списки', exact: true }).click()
  await card.locator('.list-name').click()
  await expect(page.getByRole('checkbox', { name: 'Чай' })).toBeEnabled()

  await page.getByRole('button', { name: 'Существующий список', exact: true }).click()
  await page.getByRole('button', { name: 'Переименовать список', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать список' })
  await rename.getByLabel('Название списка').fill('Список из облака')
  await rename.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('heading', { name: 'Список из облака', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Завершить список', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Завершить покупки' }).click()
  await page.getByRole('button', { name: 'Завершить отмеченные', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: 'Сыр' })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeVisible()
  await expect(page.getByText(/ожидает синхронизации/i)).toHaveCount(0)
  // Archive only the marked item: the remaining item must also be protected.
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Изменить Молоко', exact: true })).toBeDisabled()
  await expect(page.locator('button[aria-label="Удалить Молоко"]:enabled')).toHaveCount(0)
  await expect(page.getByLabel('Что нужно купить?',{exact:false})).toBeDisabled()
  await expect(page.getByRole('button',{name:'Добавить товар',exact:true})).toBeDisabled()
  await expect(page.getByRole('button',{name:'Завершить список',exact:true})).toBeDisabled()
  // The other list must remain independently usable.
  await card.locator('.list-name').click()
  await expect(page.getByRole('checkbox',{name:'Чай',exact:true})).toBeEnabled()
  await expect(page.getByLabel('Что нужно купить?',{exact:false})).toBeEnabled()
  await page.getByRole('button',{name:'Список из облака',exact:true}).locator('.list-name').click()
  await page.reload()
  await expect(page.getByRole('checkbox',{name:'Молоко',exact:true})).toBeDisabled()
  await expect(page.getByRole('heading', { name: 'Список из облака', exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Сыр' })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: 'Молоко' })).toBeVisible()
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(archive.getByText('Сыр', { exact: true })).toBeVisible()
  await expect(archive.getByText('Молоко', { exact: true })).toHaveCount(0)
  await expect(archive.getByText('Ожидает синхронизации', { exact: true })).toBeVisible()
  await archive.getByRole('button', { name: 'Отменить операцию' }).click()
  await page.getByRole('button', { name: 'Основные списки', exact: true }).click()
  await page.getByRole('button', { name: 'Действия со списком', exact: true }).click()
  await page.getByRole('menuitem', { name: /Удалить список/ }).click()
  await page.getByRole('dialog', { name: 'Удалить список?' }).getByRole('button', { name: 'Удалить', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Список из облака', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: /^Архив,/ }).click()
  await expect(archive.getByText('Ожидает синхронизации', { exact: true })).toHaveCount(0)
})

test('settings radios show an outline for keyboard use and clear it on touch', async ({ page }) => {
  await page.goto('/shopping-app/')
  await page.getByRole('button', { name: 'Настройки', exact: true }).tap()
  const settings = page.getByRole('dialog', { name: 'Настройки приложения' })
  const standard = settings.getByRole('radio', { name: 'Стандартный (горизонтальная лента)', exact: true })
  const large = settings.getByRole('radio', { name: 'Крупный (горизонтальная лента)', exact: true })
  await expect(standard).toHaveCSS('outline-style', 'none')
  await standard.tap()
  await expect(standard).toBeChecked()
  await expect(standard).toHaveCSS('outline-style', 'none')
  await standard.press('Space')
  await expect(standard).toBeFocused()
  await expect(standard).toHaveCSS('outline-style', 'solid')
  await expect(standard).toHaveCSS('outline-color', 'rgb(37, 99, 76)')
  await large.tap()
  await expect(large).toBeChecked()
  await expect(large).toHaveCSS('outline-style', 'none')
})


test('touch and dialog autofocus avoid focus rings while keyboard focus remains visible', async ({ page }) => {
  await page.goto('/shopping-app/')
  const create = page.getByRole('button', { name: 'Новый список', exact: true })
  await create.tap()
  await expect(page.getByRole('heading', { name: 'Список', exact: true })).toBeVisible()
  const pencil = page.getByRole('button', { name: 'Переименовать список', exact: true })
  await pencil.tap()
  const dialog = page.getByRole('dialog', { name: 'Переименовать список' })
  const cancel = dialog.getByRole('button', { name: 'Отмена', exact: true })
  await cancel.focus()
  await expect(cancel).toHaveCSS('outline-style', 'none')
  await page.keyboard.press('Shift+Tab')
  const focused = dialog.locator(':focus')
  await expect(focused).toHaveCSS('outline-style', 'solid')
  await expect(focused).toHaveCSS('outline-color', 'rgb(37, 99, 76)')
  await cancel.tap()
  await expect(dialog).toBeHidden()
  await expect(create).toHaveCSS('outline-style', 'none')
  await page.getByLabel('Что нужно купить?', { exact: false }).fill('Чай\nКофе')
  await page.getByRole('button', { name: 'Добавить товар', exact: true }).tap()
  await expect(page.getByRole('checkbox', { name: 'Чай' })).toBeVisible()
  const sort = page.getByLabel('Сортировка товаров', { exact: true })
  const addBox = (await page.getByRole('button', {name:'Добавить товар'}).boundingBox())!
  const sortBox = (await page.locator('.item-sort').boundingBox())!
  expect(sortBox.y).toBeGreaterThanOrEqual(addBox.y + addBox.height)
  expect(Math.abs(sortBox.x + sortBox.width - addBox.x - addBox.width)).toBeLessThan(2)
  const slot = (await page.locator('.open-list-sync-slot').boundingBox())!
  const complete = (await page.getByRole('button', {name:'Завершить список',exact:true}).boundingBox())!
  expect(slot.x + slot.width).toBeLessThanOrEqual(complete.x + 1)
  expect(slot.width).toBe(complete.width)
  expect(slot.height).toBe(complete.height)
  await sort.focus()
  await expect(page.locator('.item-sort')).toHaveCSS('outline-style', 'none')
  await sort.press('ArrowDown')
  await expect(page.locator('.item-sort')).toHaveCSS('outline-style', 'solid')
  await expect(page.locator('.item-sort')).toHaveCSS('outline-color', 'rgb(37, 99, 76)')
})

test('marks and clears all items in the active local list without completing it', async ({page}) => {
  await page.goto('/shopping-app/')
  const input = page.getByLabel('Что нужно купить?',{exact:false})
  for (const name of ['Чай','Кофе']) {
    await input.fill(name)
    await page.getByRole('button',{name:'Добавить товар'}).click()
    await expect(page.getByRole('checkbox',{name,exact:true})).toBeVisible()
  }
  const listMenu = page.getByRole('button',{name:'Действия со списком',exact:true})
  const menu = page.getByRole('button',{name:'Завершить список',exact:true})
  await listMenu.click()
  await expect(page.getByRole('menuitem',{name:'Отметить всё купленным',exact:true})).toHaveCount(0)
  await expect(page.getByRole('menuitem',{name:'Снять все отметки',exact:true})).toHaveCount(0)
  await page.getByRole('button',{name:'Закрыть меню',exact:true}).click({ position: { x: 4, y: 4 } })
  const tea = page.getByRole('checkbox',{name:'Чай',exact:true})
  const coffee = page.getByRole('checkbox',{name:'Кофе',exact:true})
  await menu.click()
  const completion = page.getByRole('menu',{name:'Завершение',exact:true})
  await expect(completion.getByRole('menuitem',{name:'Завершить покупки',exact:true})).toBeDisabled()
  await expect(completion.getByRole('menuitem',{name:'Завершить список',exact:true})).toBeEnabled()
  await expect(completion.getByRole('menuitem',{name:'Снять все отметки',exact:true})).toBeDisabled()
  await completion.getByRole('menuitem',{name:'Отметить всё купленным',exact:true}).click()
  await expect(tea).toBeChecked()
  await expect(coffee).toBeChecked()
  await page.reload()
  await expect(tea).toBeChecked()
  await expect(coffee).toBeChecked()
  await menu.click()
  await expect(completion.getByRole('menuitem',{name:'Отметить всё купленным',exact:true})).toBeDisabled()
  await expect(completion.getByRole('menuitem',{name:'Завершить покупки',exact:true})).toBeEnabled()
  await completion.getByRole('menuitem',{name:'Снять все отметки',exact:true}).click()
  await expect(tea).not.toBeChecked()
  await expect(coffee).not.toBeChecked()
})


test('E4 v2 projection: partial outcomes and exact item conflict survive visibility changes and reload',async({page})=>{
  await page.goto('/shopping-app/')
  await expect(page.getByRole('heading',{name:'Продукты',exact:true})).toBeVisible()
  // Presentation fixture at a durable receipt boundary. Worker/receipt
  // validation is tested separately; this tests the actual application UI.
  await page.evaluate(async()=>{
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{
      const request=indexedDB.open('shopping-app')
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
    })
    const accountId=crypto.randomUUID(),profileId=crypto.randomUUID(),remoteListId=crypto.randomUUID(),
      marker=crypto.randomUUID(),operationId=crypto.randomUUID(),localListId='groceries'
    const key=(id:string)=>JSON.stringify([accountId,id])
    const createdAt=Date.now()
    const item=(name:string,listId=localListId)=>({id:crypto.randomUUID(),listId,name,purchased:false,createdAt})
    const [deleted,preserved,disputed,pending,added]=['Удалённая покупка','Сохранённая покупка','Спорная покупка','Ожидающая покупка','Новая спорная покупка'].map(name=>item(name))
    const original=[deleted,preserved,disputed,pending]
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(
      ['shoppingapp-list-v2',accountId,marker,operationId].join(':'))))
    const hex=Array.from(digest.subarray(0,16),x=>x.toString(16).padStart(2,'0')).join('')
    const serverId=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
    const fields=(i:typeof deleted)=>({name:i.name,purchased:false,quantity:null,unit:null,version:1})
    const result=(i:typeof deleted,outcome:'deleted'|'preserved')=>({item_id:i.id,list_id:remoteListId,base_version:1,
      final_version:outcome==='deleted'?2:1,outcome,provenance:'applied',base_snapshot:fields(i),
      final_snapshot:{...fields(i),version:outcome==='deleted'?2:1,deleted:outcome==='deleted'},
      archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null})
    const conflicts=[disputed,added].map(i=>({conflict_id:crypto.randomUUID(),list_id:remoteListId,subject_kind:'item',
      subject_id:i.id,revision:1,choices:['preserve','delete'],observed:{name:i.name}}))
    try{
      await new Promise<void>((resolve,reject)=>{
        const tx=db.transaction(['localProfileRegistry','accountListMappings','accountItems','accountItemVersions','accountCompletionRequests'],'readwrite')
        tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)
        const profiles=tx.objectStore('localProfileRegistry'),profile=profiles.get('device')
        profile.onsuccess=()=>{
          const record=profile.result
          record.registry.profiles.push({id:profileId,cloudAccountId:accountId,login:'partial@example.test',createdAt})
          record.registry.activeProfileId=profileId;profiles.put(record)
        }
        const mappings=tx.objectStore('accountListMappings')
        mappings.put({key:key(localListId),accountId,localListId,remoteListId,cloudRevision:1,
          metadata:{name:'Частичное завершение',kind:'permanent',position:0}})
        const independent='independent',otherRemote=crypto.randomUUID(),other=item('Независимая покупка',independent)
        mappings.put({key:key(independent),accountId,localListId:independent,remoteListId:otherRemote,cloudRevision:1,
          metadata:{name:'Другой список',kind:'permanent',position:1}})
        for(const i of [preserved,disputed,pending,added,other])
          tx.objectStore('accountItems').put({key:key(i.id),accountId,item:i})
        for(const i of [...original,added,other])
          tx.objectStore('accountItemVersions').put({key:key(i.id),accountId,itemId:i.id,
            remoteListId:i.id===other.id?otherRemote:remoteListId,version:i.id===deleted.id?2:1})
        tx.objectStore('accountCompletionRequests').put({key:key(remoteListId),accountId,localListId,remoteListId,
          operationId,name:'Частичное завершение',mode:'none_purchased',fromLocalCopy:true,localKind:'permanent',createdAt,
          items:JSON.stringify(original.map(i=>[i.id,i.name,i.purchased,null,null])),
          v2:{delivery:'claimed',generation:2,saved:{identity:{ownerId:accountId,listId:remoteListId,marker,nonce:operationId,operationId:serverId},
            payload:{mode:'none_purchased',nonce:operationId,source:{list_id:remoteListId,marker},item_dependencies:{},
              expected:{source:{name:'Частичное завершение',kind:'permanent',items:Object.fromEntries(original.map(i=>[i.id,fields(i)]))}}}},
            receipt:{operationId:serverId,state:'partial',effects:1,terminalAt:null,
              objects:[result(deleted,'deleted'),result(preserved,'preserved')],lists:[],conflicts,decisions:[]}}})
      })
    }finally{db.close()}
  })
  await page.reload()
  const nav=page.getByRole('navigation',{name:'Списки покупок'})
  const card=nav.getByRole('button',{name:'Частичное завершение',exact:true})
  const cardConflict=nav.getByRole('button',{name:'Конфликт синхронизации — Частичное завершение',exact:true})
  const openedConflict=page.locator('.open-list-sync[data-sync-state="conflict"]')
  const workspace=page.getByRole('dialog',{name:'Синхронизация',exact:true})
  const row=workspace.getByRole('button',{name:/Завершение списка.*Частичное завершение/})
  const checkWorkspace=async()=>{
    await expect(workspace.getByRole('group',{name:'Конфликты',exact:true})).toBeVisible()
    await expect(row).toHaveAttribute('aria-expanded','true')
    for(const [name,status] of [['Удалённая покупка','Удалён без архива'],['Сохранённая покупка','Сохранён'],
      ['Спорная покупка','Требуется решение'],['Ожидающая покупка','Ожидает удаления без архива'],
      ['Новая спорная покупка','Требуется решение']]){
      await expect(row.locator('..').locator('.sync-workspace-child').filter({has:page.getByText(name,{exact:true})})).toContainText(status)
    }
    await expect(workspace.getByLabel('Незавершённые операции')).toHaveText('1')
    await expect(workspace.getByRole('button',{name:'Отменить операцию',exact:true})).toHaveCount(0)
    await expect(workspace.getByRole('button',{name:'Сверить с облаком',exact:true})).toBeDisabled()
    await workspace.getByRole('button',{name:'Закрыть синхронизацию'}).click()
    await expect(workspace).toHaveCount(0)
  }
  await expect(cardConflict).toBeVisible()
  await cardConflict.click();await checkWorkspace()
  await card.locator('.list-symbol').click()
  await expect(card).toHaveAttribute('aria-pressed','true')
  await expect(openedConflict).toBeVisible()
  await openedConflict.click();await checkWorkspace()
  const added=page.getByRole('button',{name:'Конфликт синхронизации — Новая спорная покупка',exact:true})
  const disputed=page.getByRole('button',{name:'Конфликт синхронизации — Спорная покупка',exact:true})
  const waiting=page.getByRole('button',{name:'Ожидание синхронизации — Ожидающая покупка',exact:true})
  await expect(added).toBeVisible()
  await added.click();await checkWorkspace()
  await expect(disputed).toHaveCount(0);await expect(waiting).toHaveCount(0)
  await expect(page.getByRole('checkbox',{name:'Сохранённая покупка',exact:true})).toBeDisabled()
  await expect(page.getByText('Удалённая покупка',{exact:true})).toHaveCount(0)
  await expect(page.getByLabel('Что нужно купить?',{exact:false})).toBeDisabled()
  await page.locator('.profile-menu-trigger').click()
  await page.getByRole('button',{name:'Синхронизация (1)',exact:true}).click()
  await checkWorkspace()
  // Both card geometries; click the actual indicator, not the underlying card.
  await page.getByRole('button',{name:'Настройки',exact:true}).click()
  const settings=page.getByRole('dialog',{name:'Настройки приложения'})
  const visibility=settings.getByRole('checkbox',{name:/Отображать удаляемые/})
  await expect(visibility).not.toBeChecked()
  await visibility.check()
  await settings.getByRole('group',{name:'Размер карточек списков'}).getByRole('radio',{name:/Стандартный/}).check()
  await settings.getByRole('group',{name:'Размер содержимого списка покупок'}).getByRole('radio',{name:'Стандартный',exact:true}).check()
  await settings.getByRole('button',{name:'Сохранить',exact:true}).click()
  await expect(disputed).toBeVisible();await expect(waiting).toBeVisible()
  await expect(page.getByRole('button',{name:'Конфликт синхронизации — Ожидающая покупка',exact:true})).toHaveCount(0)
  await disputed.click();await checkWorkspace()
  await waiting.click();await checkWorkspace()
  await page.reload()
  await expect(cardConflict).toBeVisible()
  await cardConflict.click();await checkWorkspace()
  await card.locator('.list-symbol').click()
  await expect(card).toHaveAttribute('aria-pressed','true')
  await expect(disputed).toBeVisible();await expect(waiting).toBeVisible()
  await expect(openedConflict).toBeVisible()
  await nav.getByRole('button',{name:'Другой список',exact:true}).locator('.list-symbol').click()
  await expect(page.getByRole('checkbox',{name:'Независимая покупка',exact:true})).toBeEnabled()
})

test('SC-6: incoming updates keep the viewport and preserve editor intent without a conflict menu', async ({ page }) => {
  const accountId = randomUUID(), listId = randomUUID(), otherId = randomUUID(), itemId = randomUUID()
  const created_at = '2026-01-01T10:00:00Z'
  const original = { id: itemId, list_id: listId, name: 'Овсянка', purchased: false, version: 1, created_at, quantity: 1, unit: 'уп.' }
  const lists = [listId, otherId].map((id, position) => ({ id, owner_id: accountId, position, revision: 1,
    kind: 'permanent', name: position ? 'Другой список' : 'Основной список', symbol: '🛒' }))
  const purchases = Array.from({ length: 28 }, (_, i) => ({ ...original, id: randomUUID(), name: 'Покупка ' + (i + 1),
    created_at: new Date(Date.parse(created_at) + (i + 1) * 1000).toISOString() }))
  const delta = (position: number, row: typeof original, deleted = false) => ({
    event_position: String(position), list_id: row.list_id, entity_id: row.id, entity: 'item', deleted, snapshot: deleted ? null : row,
    ...(deleted ? { semantics: { operation_id: randomUUID(), event_reason: 'deleted', source_name: row.name } } : {}),
  })
  let response: unknown = { position: '10', lists, items: [original, ...purchases] }
  await page.exposeFunction('recoveryRpc', (method: string) => {
    if (!['snapshot_e4_account_changes', 'pull_e4_account_changes_v2'].includes(method)) throw new Error('Unexpected RPC: ' + method)
    return { data: response, error: null }
  })
  await page.goto('/shopping-app/')
  await page.addScriptTag({ content: await buildRecoveryHarness() })
  const fixture = await page.evaluateHandle(async account => {
    const harness = window.recovery, db = harness.createStorage('sc6-webkit', true)
    const pull = () => harness.pullSemanticAccountFeed(harness.makeRecoverySqlClient(), db, account, () => true, undefined, true)
    await pull()
    const workspace = await harness.mountFeatureListApp(db, account)
    return { db, pull: async () => { await pull(); workspace.refresh() } }
  }, accountId)
  const rail = page.getByRole('navigation', { name: 'Списки покупок' })
  await rail.getByRole('button', { name: 'Основной список', exact: true }).click()
  const anchor = page.locator(`[data-item-id="${purchases[12].id}"]`)
  const top = await anchor.evaluate(node => {
    window.scrollTo(0, window.scrollY + node.getBoundingClientRect().top - 100)
    return node.getBoundingClientRect().top
  })
  const added = { ...original, id: randomUUID(), name: 'Покупка с другого устройства', created_at: '2026-01-02T10:00:00Z' }
  response = { head: '11', through: '11', events: [delta(11, added)] }
  await fixture.evaluate(f => f.pull())
  await expect(page.getByRole('checkbox', { name: /Покупка с другого устройства/ })).toHaveCount(1)
  await expect.poll(() => anchor.evaluate((node, y) => Math.abs(node.getBoundingClientRect().top - y), top)).toBeLessThan(3)

  await page.getByRole('button', { name: 'Изменить Овсянка', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Редактирование товара' })
  const name = editor.getByLabel('Название')
  await name.fill('Моя овсянка')
  await name.evaluate((node: HTMLInputElement) => node.setSelectionRange(3, 5))
  await expect.poll(() => fixture.evaluate((f, account) => f.db.readAccountSemanticState(account), accountId))
    .toMatchObject({ editorDraft: { name: 'Моя овсянка' } })
  const changed = { ...original, version: 2, quantity: 4 }
  response = { head: '12', through: '12', events: [delta(12, changed)] }
  await fixture.evaluate(f => f.pull())
  await expect(page.getByRole('checkbox', { name: 'Овсянка · 4 уп.', exact: true })).toHaveCount(1)
  await expect(name).toHaveValue('Моя овсянка')
  await expect(name).toBeFocused()
  expect(await name.evaluate((node: HTMLInputElement) => [node.selectionStart, node.selectionEnd])).toEqual([3, 5])

  const independent = { ...added, id: randomUUID(), list_id: otherId, name: 'Независимая покупка' }
  response = { head: '14', through: '14', events: [delta(13, changed, true), delta(14, independent)] }
  await fixture.evaluate(f => f.pull())
  const notice = page.getByRole('dialog', { name: 'Товар удалён' })
  await expect(notice).toContainText('Овсянка')
  await expect(editor).toHaveCount(0)
  expect(await fixture.evaluate((f, account) => f.db.readAccountItems(account), accountId))
    .toContainEqual(expect.objectContaining({ id: independent.id, listId: otherId }))
  await notice.getByRole('button', { name: 'Понятно' }).click()
  const draft = page.getByRole('dialog', { name: 'Несохранённые изменения товара' })
  await expect(draft).toContainText('Моя овсянка')
  expect(await fixture.evaluate((f, account) => f.db.readScQueue(account), accountId)).toEqual([])
  await draft.getByRole('button', { name: 'Отказаться от изменений' }).click()
  await expect(draft).toHaveCount(0)
  await expect(rail.getByRole('button', { name: 'Основной список', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.locator('.profile-menu-trigger').click()
  await page.getByRole('button', { name: 'Синхронизация', exact: true }).click()
  const sync = page.getByRole('dialog', { name: 'Синхронизация' })
  await expect(sync).toBeVisible()
  await expect(sync.getByText(/конфликт|согласовани|восстановить/i)).toHaveCount(0)
  await sync.getByRole('button', { name: 'Закрыть синхронизацию' }).click()
  await rail.getByRole('button', { name: 'Другой список', exact: true }).click()
  await expect(page.getByRole('checkbox', { name: /Независимая покупка/ })).toBeVisible()
  await fixture.evaluate(f => f.db.close())
})


// Native iOS contact predictions are not exposed by desktop WebKit. These
// assertions prove the shared purchase-entry DOM contract and actual writes;
// physical keyboard acceptance remains separate.
for (const mode of ['local', 'sc-account'] as const) {
  test('SC-8.4.3.2: purchase entry stays independent of autofill forms in ' + mode, async ({ page }) => {
    await page.goto('/shopping-app/')
    const account = randomUUID()
    let closeFixture: (() => Promise<void>) | undefined
    if (mode === 'sc-account') {
      const list = randomUUID()
      const snapshot = { position: '1', lists: [{ id: list, owner_id: account, name: 'Существующий список',
        kind: 'permanent', position: 0, revision: 1, symbol: '🛒' }], items: [] }
      await page.exposeFunction('recoveryRpc', (method: string) => {
        if (method !== 'snapshot_e4_account_changes') throw new Error('Unexpected RPC: ' + method)
        return { data: snapshot, error: null }
      })
      await page.addScriptTag({ content: await buildRecoveryHarness() })
      const db = await page.evaluateHandle(async accountId => {
        const h = window.recovery, storage = h.createStorage('purchase-entry-' + accountId, true)
        await h.pullSemanticAccountFeed(h.makeRecoverySqlClient(), storage, accountId, () => true, undefined, true)
        await h.mountFeatureListApp(storage, accountId)
        return storage
      }, account)
      closeFixture = async () => { await db.evaluate(storage => storage.close()) }
    }
    try {
      const input = page.getByLabel('Что нужно купить? (можно несколько строк)')
      const add = page.getByRole('button', { name: 'Добавить товар' })
      const rail = page.getByRole('navigation', { name: 'Списки покупок' })
      const old = mode === 'local' ? 'Продукты' : 'Существующий список'
      const assertEntry = async () => {
        await expect(input).toBeEnabled()
        await expect(input).toHaveAttribute('autocomplete', 'off')
        await expect(input).toHaveAttribute('autocorrect', 'on')
        await expect(input).toHaveAttribute('autocapitalize', 'sentences')
        await expect(input).toHaveAttribute('inputmode', 'text')
        expect(await input.evaluate((node: HTMLTextAreaElement) => ({
          tag: node.tagName, form: node.form !== null, name: node.name, id: node.id, spellcheck: node.spellcheck,
        }))).toEqual({ tag: 'TEXTAREA', form: false, name: '', id: '', spellcheck: true })
        await expect(add).toHaveAttribute('type', 'button')
      }
      await rail.getByRole('button', { name: old, exact: true }).locator('.list-name').click()
      await expect(page.getByRole('heading', { name: old, exact: true })).toBeVisible()
      await assertEntry()
      await input.fill('Молоко')
      await add.click()
      await expect(page.getByRole('checkbox', { name: 'Молоко', exact: true })).toHaveCount(1)
      const created = await createDefaultList(page)
      await assertEntry()
      await expect(add).toBeDisabled()
      await input.fill('Чай')
      await input.press('End')
      await input.press('Enter')
      await expect(input).toHaveValue('Чай\n')
      await expect(page.getByRole('checkbox', { name: 'Чай', exact: true })).toHaveCount(0)
      await input.fill('Чай\nХлеб')
      await add.click()
      await expect(page.getByRole('checkbox', { name: 'Чай', exact: true })).toHaveCount(1)
      await expect(page.getByRole('checkbox', { name: 'Хлеб', exact: true })).toHaveCount(1)
      await expect(input).toHaveValue('')
      await assertEntry()
      await rail.getByRole('button', { name: old, exact: true }).locator('.list-name').click()
      await expect(page.getByRole('heading', { name: old, exact: true })).toBeVisible()
      await assertEntry()
      await expect(page.getByRole('checkbox', { name: 'Молоко', exact: true })).toHaveCount(1)
      await rail.getByRole('button', { name: created, exact: true }).locator('.list-name').click()
      await expect(page.getByRole('heading', { name: created, exact: true })).toBeVisible()
      await assertEntry()
      await input.fill('Кофе')
      await add.focus()
      await add.press('Enter')
      await expect(page.getByRole('checkbox', { name: 'Кофе', exact: true })).toHaveCount(1)
      await expect(input).toHaveValue('')
    } finally { await closeFixture?.() }
  })
}


test('AR-10.3: restored cloud card, manual rail position across Pull and semantic replacement', async ({page}) => {
  const account = randomUUID()
  const ids = Array.from({length:6},()=>randomUUID())
  const lists = ids.map((id,position)=>({id,owner_id:account,position,revision:1,kind:'permanent',
    name:'Облачная карточка '+(position+1),symbol:'🛒'}))
  let response:unknown={position:'10',lists,items:[]}
  await page.exposeFunction('recoveryRpc',(method:string)=>{
    if(!['snapshot_e4_account_changes','pull_e4_account_changes_v2'].includes(method))throw Error('Unexpected '+method)
    return {data:response,error:null}
  })
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:await buildRecoveryHarness()})
  const fixture=await page.evaluateHandle(async ({account,ids})=>{
    const h=window.recovery, db=h.createStorage('ar103-'+account,true)
    const pull=()=>h.pullSemanticAccountFeed(h.makeRecoverySqlClient(),db,account,()=>true,undefined,true)
    await pull()
    const maps=await db.readLocalListMappings(account)
    const localIds=ids.map(id=>maps.find(row=>row.remoteListId===id)!.localListId)
    localStorage.setItem('shopping-workspace:'+account+':list',localIds[5])
    localStorage.setItem('shopping-workspace:'+account+':list-preferences',JSON.stringify({order:localIds,sorts:{}}))
    localStorage.setItem('shopping-workspace:'+account+':card-size','standard')
    const workspace=await h.mountFeatureListApp(db,account,true)
    return {db,localIds,setLocked:workspace.setLocked,refresh:workspace.refresh,pull:async()=>{await pull();workspace.refresh()}}
  },{account,ids})
  const rail=page.getByRole('navigation',{name:'Списки покупок'})
  const selected=rail.getByRole('button',{name:'Облачная карточка 6',exact:true})
  const fallback=rail.getByRole('button',{name:'Облачная карточка 5',exact:true})
  const order=async()=>rail.locator('.list-select').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('title')))
  const input=page.getByLabel('Что нужно купить?',{exact:false})
  await expect(selected).toHaveAttribute('aria-pressed','true')
  await expect(input).toBeDisabled()
  await expect.poll(order).toEqual(lists.map(row=>row.name))
  // Native scroll anchoring may already show the selected card. Establish
  // a clipped geometry without sending an intentional user-scroll event.
  await rail.evaluate(node=>node.scrollTo({left:0,behavior:'instant'}))
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  await fixture.evaluate(f=>f.setLocked(false))
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  expect(await order()).toEqual(lists.map(row=>row.name))
  // While a new selection waits for readiness, a horizontal gesture takes
  // precedence; unlocking must not drag the user's rail back.
  await fixture.evaluate(f=>f.setLocked(true))
  await expect(input).toBeDisabled()
  await fallback.evaluate((node:HTMLButtonElement)=>node.click())
  await expect(fallback).toHaveAttribute('aria-pressed','true')
  await rail.evaluate(node=>{
    node.dispatchEvent(new WheelEvent('wheel',{deltaX:-100,bubbles:true}))
    node.scrollTo({left:0,behavior:'instant'})
  })
  await fixture.evaluate(f=>f.setLocked(false))
  await expect(input).toBeEnabled()
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  await expect.poll(()=>fixture.evaluate((f,a)=>f.db.readAccountSemanticState(a),account)).toMatchObject({context:{listId:ids[4]}})
  await selected.evaluate((node:HTMLButtonElement)=>node.click())
  await expect(selected).toHaveAttribute('aria-pressed','true')
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  await expect.poll(()=>fixture.evaluate((f,a)=>f.db.readAccountSemanticState(a),account)).toMatchObject({context:{listId:ids[5]},activity:[ids[5],ids[4]]})
  await rail.evaluate(node=>node.scrollTo({left:0,behavior:'instant'}))
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  const item={id:randomUUID(),list_id:ids[5],name:'Обычное входящее изменение',purchased:false,version:1,
    created_at:'2026-12-08T00:00:00Z',quantity:null,unit:null}
  response={head:'11',through:'11',events:[{event_position:'11',list_id:ids[5],entity_id:item.id,entity:'item',deleted:false,snapshot:item}]}
  await fixture.evaluate(f=>f.pull())
  await expect(page.getByRole('checkbox',{name:item.name,exact:true})).toHaveCount(1)
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  expect(await order()).toEqual(lists.map(row=>row.name))
  response={head:'12',through:'12',events:[{event_position:'12',list_id:ids[5],entity_id:ids[5],entity:'list',deleted:true,snapshot:null,
    semantics:{operation_id:randomUUID(),event_reason:'deleted',source_name:lists[5].name}}]}
  await fixture.evaluate(f=>f.pull())
  const notice=page.getByRole('dialog',{name:'Список удалён',exact:true})
  await expect(notice).toBeVisible()
  await expect(selected).toHaveCount(0)
  await notice.getByRole('button',{name:'Понятно',exact:true}).click()
  await expect(fallback).toHaveAttribute('aria-pressed','true')
  await input.fill('Не стирать новый ввод')
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(true)
  await expect(input).toHaveValue('Не стирать новый ввод')
  await expect(page.getByRole('button',{name:'Добавить товар',exact:true})).toBeEnabled()
  await input.fill('')
  expect(await order()).toEqual(lists.slice(0,5).map(row=>row.name))
  // A queued local deletion hides the selected card without replacing its
  // active ID. Cancelling restores that card, not a new selection/reveal.
  await rail.evaluate(node=>node.scrollTo({left:0,behavior:'instant'}))
  const request=await fixture.evaluate(async (f,{account,id,operationId})=>{
    const request={accountId:account,localListId:f.localIds[4],remoteListId:id,
      operationId,mode:'delete_list' as const,name:'Облачная карточка 5',confirmedMarked:false,createdAt:Date.now()}
    await f.db.queueScComposition(request,true)
    f.refresh()
    return request
  },{account,id:ids[4],operationId:randomUUID()})
  await expect(fallback).toHaveCount(0)
  await expect(page.getByText('Список скрыт до подтверждения операции.',{exact:false})).toBeVisible()
  expect(await page.evaluate(a=>localStorage.getItem('shopping-workspace:'+a+':list'),account)).toBe(request.localListId)
  await fixture.evaluate(async(f,r)=>{
    const saved=(await f.db.readAccountCompletionRequests(r.accountId)).find(row=>row.operationId===r.operationId)
    if(!saved?.sc||!await f.db.cancelUnsentAccountCompletion(saved))throw Error('Cancellation of stored SC request failed')
    f.refresh()
  },request)
  await expect(fallback).toHaveAttribute('aria-pressed','true')
  await expect.poll(()=>rail.evaluate(node=>node.scrollLeft)).toBeLessThan(2)
  await expect.poll(()=>activeCardFullyVisible(rail)).toBe(false)
  expect(await order()).toEqual(lists.slice(0,5).map(row=>row.name))
  await fixture.evaluate(f=>f.db.close())
})
