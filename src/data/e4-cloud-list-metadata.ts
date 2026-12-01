import type { SupabaseClient } from '@supabase/supabase-js'
import { cloudListSortEnabled, isItemSort, isSortRevision, type ListSortPreference } from '../domain/list-sort'
import { cloudListSymbolsEnabled, isListSymbol } from '../domain/list-symbols'

/** E4 cloud metadata is read-only until a versioned server mutation protocol is verified. */
export interface CloudListMetadata extends Partial<ListSortPreference> {
  id: string
  ownerId: string
  name: string
  kind: 'permanent' | 'oneoff'
  position: number
  revision: number
  /** Absent on pre-057 feed rows and immutable legacy receipts. */
  symbol?: string
  /** Existing server revision timestamp, when supplied by a feed snapshot. */
  updatedAt?: number
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function parseCloudListMetadata(rows: unknown, accountId: string): CloudListMetadata[] {
  if (!uuid.test(accountId)) throw new Error('Verified account ID required')
  if (!Array.isArray(rows)) throw new Error('Invalid cloud list metadata')
  const ids = new Set<string>()
  return rows.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cloud list metadata')
    const row = value as Record<string, unknown>
    const hasSort = row.sort_mode !== undefined || row.sort_revision !== undefined
    if (typeof row.id !== 'string' || !uuid.test(row.id) || ids.has(row.id) ||
        row.owner_id !== accountId || typeof row.name !== 'string' ||
        !row.name.trim() || row.name.trim().length > 120 ||
        (row.kind !== 'permanent' && row.kind !== 'oneoff') ||
        (row.symbol !== undefined && !isListSymbol(row.symbol)) ||
        (hasSort && (!isItemSort(row.sort_mode) || !isSortRevision(row.sort_revision))) ||
        !Number.isSafeInteger(row.position) || (row.position as number) < 0 ||
        !Number.isSafeInteger(row.revision) || (row.revision as number) < 0) {
      throw new Error('Invalid or unauthorized cloud list metadata')
    }
    ids.add(row.id)
    const updatedAt = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN
    return { ...(Number.isFinite(updatedAt) ? { updatedAt } : {}), id: row.id, ownerId: accountId, name: row.name,
      ...(isListSymbol(row.symbol) ? { symbol: row.symbol } : {}),
      ...(isItemSort(row.sort_mode) && isSortRevision(row.sort_revision) ? { sortMode: row.sort_mode, sortRevision: row.sort_revision } : {}), kind: row.kind, position: row.position as number, revision: row.revision as number }
  })
}

/** Call only after an additive E4 migration is verified on an isolated lab. */
export async function fetchCloudListMetadata(
  client: Pick<SupabaseClient, 'from'>, accountId: string,
): Promise<CloudListMetadata[]> {
  if (!uuid.test(accountId)) throw new Error('Verified account ID required')
  const rows: unknown[] = []
  for (let from = 0; ; from += 500) {
    const { data, error } = await client.from('shopping_lists')
      .select((cloudListSymbolsEnabled() ? 'id,owner_id,name,kind,position,revision,symbol' : 'id,owner_id,name,kind,position,revision') + (cloudListSortEnabled() ? ',sort_mode,sort_revision' : ''))
      .eq('owner_id', accountId)
      .is('deleted_at', null)
      .order('position', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + 499)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < 500) {
      const parsed = parseCloudListMetadata(rows, accountId)
      if (cloudListSymbolsEnabled() && parsed.some(row => row.symbol === undefined)) throw new Error('Missing cloud list symbol')
      if (cloudListSortEnabled() && parsed.some(row => row.sortMode === undefined)) throw new Error('Missing cloud list sort preference')
      return parsed
    }
  }
}
