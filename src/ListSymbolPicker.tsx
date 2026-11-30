import { lists } from './domain/shopping'

export const defaultListSymbol = '🛒'
const symbols = [
  [defaultListSymbol, 'Корзина'], [lists[0].symbol, 'Зелень'], [lists[1].symbol, 'Метла'],
  ['🍎', 'Яблоко'], ['🧴', 'Флакон'], ['🐾', 'Лапы'], ['🧰', 'Инструменты'],
  ['🎁', 'Подарок'], ['🎒', 'Рюкзак'], ['🪴', 'Растение'], ['💊', 'Лекарства'],
]

/** Choose from the current profile's known lists; storage still validates uniqueness. */
export function automaticListDefaults(existing: readonly { name: string; symbol: string }[], random = Math.random) {
  const occupied = new Set(existing.map(row => row.name.trim().toLowerCase()))
  let name = 'Список'
  for (let suffix = 2; occupied.has(name.toLowerCase()); suffix++) name = 'Список (' + suffix + ')'
  const used = new Set(existing.map(row => row.symbol))
  const free = symbols.map(([symbol]) => symbol).filter(symbol => !used.has(symbol))
  return { name, kind: 'permanent' as const, symbol: free.length ? free[Math.floor(random() * free.length)] : defaultListSymbol }
}

export function ListSymbolPicker({ value, onChange, disabled }: {
  value: string
  onChange: (symbol: string) => void
  disabled?: boolean
}) {
  const options = symbols.some(([symbol]) => symbol === value)
    ? symbols : [...symbols, [value, 'Текущая пиктограмма']]
  return <fieldset className="list-symbol-picker" disabled={disabled}>
    <legend>Пиктограмма списка</legend>
    {options.map(([symbol, name]) => <button type="button" key={symbol}
      aria-label={name} aria-pressed={value === symbol} onClick={() => onChange(symbol)}>
      <span aria-hidden="true">{symbol}</span>
    </button>)}
  </fieldset>
}
