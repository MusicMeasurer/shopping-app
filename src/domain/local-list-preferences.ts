import { isItemSort } from './list-sort'
import type { ItemSort } from './shopping'

export interface LocalListPreferences {
  order: string[]
  sorts: Record<string, ItemSort>
}

export function readLocalListPreferences(scope: string): LocalListPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(scope + ':list-preferences') ?? 'null')
    if (value && typeof value === 'object') {
      const order: string[] = Array.isArray(value.order)
        ? [...new Set<string>(value.order.filter((id: unknown): id is string => typeof id === 'string'))] : []
      const sorts = Object.fromEntries(Object.entries(value.sorts ?? {}).filter(
        (entry): entry is [string, ItemSort] => isItemSort(entry[1])))
      return {order, sorts}
    }
  } catch { /* local preference storage may be unavailable */ }
  return {order: [], sorts: {}}
}

export function saveLocalListPreferences(scope: string, preferences: LocalListPreferences) {
  try { localStorage.setItem(scope + ':list-preferences', JSON.stringify(preferences)) } catch { /* preferences remain in memory */ }
}

// Retain IDs temporarily absent during loading or a pending local action.
export function rememberListOrder(order: string[], ids: readonly string[]): string[] {
  const known = new Set(order)
  const missing = ids.filter(id => !known.has(id))
  return missing.length ? [...order, ...missing] : order
}

export function applyListOrder<T extends {id: string}>(rows: readonly T[], order: readonly string[]): T[] {
  const rank = new Map(order.map((id,index) => [id,index]))
  return [...rows].sort((a,b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length))
}

export function moveLocalList(order: string[], ids: readonly string[], id: string, target: string): string[] {
  const next = [...rememberListOrder(order, ids)]
  const from = next.indexOf(id), to = next.indexOf(target)
  if (from < 0 || to < 0 || from === to) return order
  next.splice(from,1)
  next.splice(to,0,id)
  return next
}
