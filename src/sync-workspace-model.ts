import type { DisplaySyncIndicatorState } from './SyncIndicator'

// A projection of the account-scoped ledger, not a second operation store.
export type SyncRowState = Exclude<DisplaySyncIndicatorState, 'success'>
export type SyncReadiness = 'loading' | 'offline' | 'unconfirmed' | 'confirmed'
export type SyncEntry = { listId?: string; itemId?: string }
export interface SyncRow {
  id: string
  listIds: readonly string[]
  itemIds?: readonly string[]
  state: SyncRowState
  counted: boolean
  title: string
  context?: string
  description: string
  details?: readonly { label: string; value: string }[]
  children?: readonly { id: string; title: string; status: string }[]
  actions?: readonly { id: string; label: string; disabled?: boolean }[]
}
const priority: Record<SyncRowState, number> = { conflict: 0, error: 1, running: 2, waiting: 3 }
export const syncGroups = [
  { key: 'conflicts', label: 'Конфликты', states: ['conflict'] },
  { key: 'errors', label: 'Ошибки синхронизации', states: ['error'] },
  { key: 'pending', label: 'Ожидающие операции', states: ['running','waiting'] },
] as const
export function orderedSyncRows(rows: readonly SyncRow[]): SyncRow[] {
  // The upstream projection supplies a stable order and one row per parent.
  return [...rows].sort((a,b) => priority[a.state] - priority[b.state])
}
export function syncOperationCount(rows: readonly SyncRow[]): number {
  return new Set(rows.filter(row => row.counted).map(row => row.id)).size
}
export function firstSyncTarget(rows: readonly SyncRow[], entry?: SyncEntry): string | undefined {
  const ordered = orderedSyncRows(rows)
  const match = ordered.find(row => (!entry?.listId || row.listIds.includes(entry.listId)) &&
    (!entry?.itemId || row.itemIds?.includes(entry.itemId)))
  return (match ?? ordered[0])?.id
}
export function nextSyncTarget(previous: readonly SyncRow[], rows: readonly SyncRow[], id: string): string | undefined {
  const ordered = orderedSyncRows(rows)
  if (ordered.some(row => row.id === id)) return id
  const before = orderedSyncRows(previous)
  const index = before.findIndex(row => row.id === id)
  for (const candidate of before.slice(index + 1)) {
    if (ordered.some(row => row.id === candidate.id)) return candidate.id
  }
  return ordered[0]?.id
}
export function syncEmptySuccess(rows: readonly SyncRow[], readiness: SyncReadiness): boolean {
  return readiness === 'confirmed' && rows.length === 0
}
export type ListActionKind = 'delete' | 'complete' | 'archive_purchased' | 'merge' | 'rename' | 'kind' | 'reorder'
export function listActionLocksItems(kind: ListActionKind, terminal: boolean): boolean {
  return !terminal && (kind === 'delete' || kind === 'complete' || kind === 'archive_purchased' || kind === 'merge')
}
// Never infer a reversible operation from a missing response. The server must
// serialize cancellation with the original mutation and establish zero effects.
export function listCancellationAvailability(state: 'unsent' | 'unknown' | 'confirmed_zero' | 'partial' | 'complete'): 'available' | 'verify' | 'unavailable' {
  if (state === 'unsent' || state === 'confirmed_zero') return 'available'
  if (state === 'unknown') return 'verify'
  return 'unavailable'
}
