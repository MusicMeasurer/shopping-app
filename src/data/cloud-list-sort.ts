import type { SupabaseClient } from '@supabase/supabase-js'
import { isItemSort, isSortRevision, type BoundListSortOperation, type ListSortPreference } from '../domain/list-sort'
import type { Storage } from './storage'

export async function sendCloudListSort(client: Pick<SupabaseClient,'rpc'>, accountId: string, op: BoundListSortOperation): Promise<ListSortPreference> {
  if (!isItemSort(op.mode)) throw new Error('Invalid list sort preference')
  const { data, error } = await client.rpc('apply_e4_list_sort_v2', { p_operation: op.operationId, p_list: op.remoteListId, p_sort_mode: op.mode })
  if (error) throw error
  if (!data || typeof data !== 'object' || data.operation_id !== op.operationId ||
      data.owner_id !== accountId || data.list_id !== op.remoteListId || data.sort_mode !== op.mode ||
      !isSortRevision(data.sort_revision)) throw new Error('Invalid sort confirmation')
  return { sortMode: op.mode, sortRevision: data.sort_revision }
}

export async function syncAccountListSorts(storage: Storage, client: Pick<SupabaseClient,'rpc'>,
  accountId: string, isActive: () => boolean, onlyListId?: string, onChanged = () => {}) {
  let failed = false
  const blocked = new Set<string>()
  for (const op of await storage.readPendingAccountListSorts(accountId)) {
    if (!isActive()) break
    if ((onlyListId && op.localListId !== onlyListId) || blocked.has(op.localListId)) continue
    const ledger = storage.listSyncLedger
    try {
      ledger?.begin(accountId,op.operationId,[op.localListId],'lists')
      const confirmed = await sendCloudListSort(client,accountId,op)
      if (!isActive()) break
      if (await storage.finishAccountListSort(accountId,op,confirmed)) ledger?.confirm(accountId,op.operationId,[op.localListId])
      else ledger?.cancel(accountId,op.operationId)
      onChanged()
    } catch (error) {
      if (!isActive()) break
      const rejection = error as {code?:string;message?:string}
      if (rejection.code === 'P0001' && rejection.message === 'List unavailable') {
        // A non-content preference cannot recreate a deleted list.
        await storage.finishAccountListSort(accountId,op)
        ledger?.cancel(accountId,op.operationId)
        onChanged()
      } else {
        failed = true
        blocked.add(op.localListId)
        ledger?.fail(accountId,op.operationId)
      }
    } finally { if (!isActive()) ledger?.cancel(accountId,op.operationId) }
  }
  return { failed }
}
