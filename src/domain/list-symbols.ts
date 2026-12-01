/** Shared client validation and one-time migration defaults (057). */
export const listSymbols = ['🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊'] as const
export function isListSymbol(value: unknown): value is string {
  return typeof value === 'string' && (listSymbols as readonly string[]).includes(value)
}
export function initialListSymbol(name: string): string {
  return name.trim().toLowerCase() === 'продукты' ? '🥬' : '🛒'
}
// Explicit compatibility gate: enable only against verified 057+ schema.
export function cloudListSymbolsEnabled(): boolean {
  return import.meta.env.VITE_CLOUD_LIST_SYMBOLS === 'true'
}
