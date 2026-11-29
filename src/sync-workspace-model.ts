import type { DisplaySyncIndicatorState } from './SyncIndicator'
import type { SyncWork } from './data/list-sync-ledger'
import type { Item } from './domain/shopping'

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

const workTitles: Record<NonNullable<SyncWork['listAction']>, string> = {delete:'Удаление списка',complete:'Завершение списка',archive_purchased:'Завершение покупок',merge:'Объединение списков',rename:'Переименование списка',kind:'Изменение типа списка',reorder:'Изменение порядка списков',create:'Создание списка'}
export function projectSyncWork(work: readonly SyncWork[], listName: (id: string) => string | undefined,
  itemName: (id: string) => string | undefined, formatItem: (item: Item) => string, online: boolean,
  canRetry: boolean, locked: (id: string) => boolean): SyncRow[] {
  return [...new Map(work.map(row => [row.id,row])).values()].map(row => {
    const change = row.itemChange
    const actions: NonNullable<SyncRow['actions']>[number][] = []
    if (row.phase === 'error' && canRetry) actions.push({id:'retry',label:'Повторить синхронизацию',disabled:!online})
    if (change && !change.cancelling && (row.phase === 'waiting' || row.phase === 'error'))
      actions.push({id:'cancel-item',label:change.deletion?'Отменить удаление':'Отменить изменения',disabled:!change.canCancel || locked(change.after.listId)})
    return {id:row.id,listIds:row.listIds,itemIds:row.itemIds ?? row.completionItems?.map(item=>item.id),state:row.phase,counted:row.kind!=='feed',
      title:change?.after.name ?? (row.listAction ? workTitles[row.listAction] : row.itemIds?.map(itemName).filter(Boolean).join(', ') || (row.kind==='feed'?'Обновление данных':row.kind==='items'?'Изменение товара':'Изменение списка')),
      context:row.listIds.map(id=>listName(id) ?? 'Скрытый или недоступный список').join(' → '),
      description:change?.cancelling?'Отмена ожидает подтверждения сервера.':row.phase==='error'?'Результат не подтверждён.':row.phase==='running'?'Выполняется синхронизация.':'Ожидает синхронизации.',
      details:change ? [{label:'Последнее подтверждённое состояние',value:change.addition?'Товара ранее не было':change.before?formatItem(change.before):'Нет подтверждённого снимка'},
        {label:'Текущее состояние',value:change.deletion?'Товар ожидает подтверждения удаления':formatItem(change.after)}] : undefined,
      children:row.completionItems?.map(item=>({id:item.id,title:item.name??itemName(item.id)??'Товар',status:item.archive===undefined?'Ожидает завершения':item.archive?'Ожидает архивирования':'Ожидает удаления без архива'})),
      actions}
  })
}

export type PendingItemIntent = 'delete' | 'archive' | 'complete'
export function completionItemIntents(work: readonly SyncWork[]): Map<string,PendingItemIntent> {
  const result = new Map<string,PendingItemIntent>()
  for (const row of work) for (const item of row.completionItems ?? [])
    result.set(item.id,item.archive===undefined?'complete':item.archive?'archive':'delete')
  return result
}

/** Presentation filter only: the source remains available to semantic recovery. */
export function pendingListHidden(kind: 'permanent'|'oneoff', intent: SyncWork['listAction'], show: boolean): boolean {
  return !show && (intent === 'delete' || (kind === 'oneoff' && intent === 'complete'))
}
