import { expect, it } from 'vitest'
import { automaticListDefaults, defaultListSymbol } from './ListSymbolPicker'

it('uses the first free normalized default name and an unused icon', () => {
  const existing = [{ name: ' список ', symbol: '🛒' }, { name: 'СПИСОК (3)', symbol: '🥬' }]
  expect(automaticListDefaults(existing, () => 0)).toEqual({ name: 'Список (2)', kind: 'permanent', symbol: '🧹' })
  expect(automaticListDefaults([], () => 0).name).toBe('Список')
})
it('falls back to the cart only when all icons are used', () => {
  const existing = ['🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊'].map((symbol, i) => ({name: i ? 'Список (' + (i + 1) + ')' : 'Список', symbol}))
  expect(automaticListDefaults(existing, () => 0.9)).toEqual({name: 'Список (12)', kind: 'permanent', symbol: defaultListSymbol})
})
