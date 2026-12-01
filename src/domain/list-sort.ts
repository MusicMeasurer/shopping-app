import type { ItemSort } from './shopping'

export const listSortModes = ['recent','name-asc','name-desc','quantity-asc','quantity-desc'] as const
export function isItemSort(value: unknown): value is ItemSort {
  return typeof value === 'string' && (listSortModes as readonly string[]).includes(value)
}
export function isSortRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
export interface ListSortPreference { sortMode: ItemSort; sortRevision: number }
export interface ListSortOperation { operationId: string; mode: ItemSort; queuedAt: number }
export interface BoundListSortOperation extends ListSortOperation { localListId: string; remoteListId: string }
export function mergeListSort(previous?: Partial<ListSortPreference>, incoming?: Partial<ListSortPreference>): Partial<ListSortPreference> {
  const validPrevious = isItemSort(previous?.sortMode) && isSortRevision(previous?.sortRevision)
  if (isItemSort(incoming?.sortMode) && isSortRevision(incoming?.sortRevision) &&
      (!validPrevious || incoming.sortRevision > previous!.sortRevision!)) {
    return { sortMode: incoming.sortMode, sortRevision: incoming.sortRevision }
  }
  return validPrevious ? { sortMode: previous!.sortMode, sortRevision: previous!.sortRevision } : {}
}
// Never enable against a pre-058 schema or legacy feed.
export function cloudListSortEnabled(): boolean {
  return import.meta.env.VITE_CLOUD_LIST_SORT === 'true' &&
    import.meta.env.VITE_LIST_INTENTS_V2 === 'true' && import.meta.env.VITE_CLOUD_LIST_SYMBOLS === 'true'
}
