import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Server operations use stable UUIDs for idempotency. A failed/ambiguous
 * request must be retried with the EXACT same payload and operation ID.
 * Never auto-rebase a version conflict: it needs explicit reconciliation.
 */
interface ItemAttributes { quantity: number | null; unit: string | null }

export type RemoteMutation =
  | { kind: 'add'; operationId: string; listId: string; itemId: string; name: string; purchased: boolean; attributes?: ItemAttributes; createdAt?: number; recoverEquivalent?: true }
  | { kind: 'update'; operationId: string; listId: string; itemId: string; expectedVersion: number; name?: string; purchased?: boolean; attributes?: ItemAttributes }
  | { kind: 'delete'; operationId: string; listId: string; itemId: string; expectedVersion: number }

export interface EquivalentPurchaseReceipt {
  ownerId: string
  listId: string
  itemId: string
  existingItemId: string
}

export interface RemoteMutationReceipt {
  operationId: string
  listRevision: number
  itemVersion: number
  equivalent?: EquivalentPurchaseReceipt
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function applyRemoteMutation(
  client: Pick<SupabaseClient, 'rpc'>,
  mutation: RemoteMutation,
  accountId?: string,
): Promise<RemoteMutationReceipt> {
  if (![mutation.operationId, mutation.listId, mutation.itemId].every(value => uuid.test(value))) {
    throw new Error('Invalid mutation identifiers')
  }
  if (mutation.kind !== 'add' && (!Number.isSafeInteger(mutation.expectedVersion) || mutation.expectedVersion < 0)) {
    throw new Error('Missing valid expected version')
  }
  if (mutation.kind === 'add' && (!mutation.name.trim() || mutation.name.trim().length > 120)) {
    throw new Error('Invalid item name')
  }
  if (mutation.kind === 'update' && mutation.name === undefined && mutation.purchased === undefined && mutation.attributes === undefined) {
    throw new Error('Empty item update')
  }
  if (mutation.kind === 'update' && mutation.name !== undefined &&
      (!mutation.name.trim() || mutation.name.trim().length > 120)) {
    throw new Error('Invalid item name')
  }
  const args = {
    p_operation: mutation.operationId,
    p_list: mutation.listId,
    p_action: mutation.kind,
    p_item: mutation.itemId,
    p_name: mutation.kind === 'delete' ? null : mutation.name ?? null,
    p_purchased: mutation.kind === 'delete' ? null : mutation.purchased ?? null,
    p_expected_version: mutation.kind === 'add' ? null : mutation.expectedVersion,
  }
  const attributes = mutation.kind === 'delete' ? undefined : mutation.attributes
  const sendLegacy = () => attributes
    ? client.rpc('apply_e4_item_change', { ...args, p_quantity: attributes.quantity, p_unit: attributes.unit })
    : client.rpc('apply_item_change', args)
  if (mutation.kind === 'add' && mutation.recoverEquivalent) {
    if (!accountId || !uuid.test(accountId) || mutation.createdAt === undefined || !Number.isSafeInteger(mutation.createdAt))
      throw new Error('Invalid late purchase identity')
    const { data, error } = await client.rpc('add_e4_late_purchase_v2', {
      p_operation: args.p_operation, p_list: args.p_list, p_item: args.p_item,
      p_name: mutation.name, p_purchased: mutation.purchased,
      p_quantity: attributes?.quantity ?? null, p_unit: attributes?.unit ?? null,
      p_created_at: new Date(mutation.createdAt).toISOString(),
    })
    if (error) throw error
    const receipt = parseRemoteMutationReceipt(data, mutation.operationId, true)
    const { owner_id, list_id, item_id, outcome, equivalent_item_id } = data as Record<string, unknown>
    if (owner_id !== accountId || list_id !== mutation.listId || item_id !== mutation.itemId ||
        (outcome !== 'added' && outcome !== 'equivalent') ||
        (outcome === 'added' ? equivalent_item_id !== undefined :
          typeof equivalent_item_id !== 'string' || !uuid.test(equivalent_item_id) || equivalent_item_id === mutation.itemId))
      throw new Error('Invalid late purchase receipt identity')
    return equivalent_item_id === undefined ? receipt : {
      ...receipt, equivalent: { ownerId: accountId, listId: mutation.listId, itemId: mutation.itemId, existingItemId: equivalent_item_id as string },
    }
  }
  let result
  if (mutation.kind === 'add' && mutation.createdAt !== undefined) {
    if (!Number.isSafeInteger(mutation.createdAt)) throw new Error('Invalid item creation time')
    result = await client.rpc('add_e4_ordered_item', {
      p_operation: args.p_operation, p_list: args.p_list, p_item: args.p_item,
      p_name: mutation.name, p_purchased: mutation.purchased,
      p_quantity: attributes?.quantity ?? null, p_unit: attributes?.unit ?? null,
      p_created_at: new Date(mutation.createdAt).toISOString(),
    })
    // Older servers lack this function. Only a definite missing-RPC response is safe to fall back from.
    if (result.error?.code === 'PGRST202') result = await client.rpc('apply_e4_item_change', {
      ...args, p_quantity: attributes?.quantity ?? null, p_unit: attributes?.unit ?? null,
    })
  } else {
    result = await sendLegacy()
  }
  const { data, error } = result
  if (error) throw error
  return parseRemoteMutationReceipt(data, mutation.operationId)
}

export function parseRemoteMutationReceipt(data: unknown, operationId: string, allowEquivalent = false): RemoteMutationReceipt {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid mutation receipt')
  const receipt = data as Record<string, unknown>
  if ((!allowEquivalent && 'equivalent_item_id' in receipt) || receipt.operation_id !== operationId ||
      !Number.isSafeInteger(receipt.list_revision) || (receipt.list_revision as number) < 0 ||
      !Number.isSafeInteger(receipt.item_version) || (receipt.item_version as number) < 0) {
    throw new Error('Invalid mutation receipt')
  }
  return {
    operationId: receipt.operation_id as string,
    listRevision: receipt.list_revision as number,
    itemVersion: receipt.item_version as number,
  }
}

export function remoteMutationPayload(mutation: RemoteMutation) {
  if (mutation.kind === 'add' && mutation.recoverEquivalent) throw new Error('Late purchase requires its dedicated RPC')
  return {
    operation_id: mutation.operationId, item_id: mutation.itemId, list_id: mutation.listId, kind: mutation.kind,
    ...(mutation.kind !== 'add' ? { expected_version: mutation.expectedVersion } : {}),
    ...(mutation.kind !== 'delete' ? {
      name: mutation.name, purchased: mutation.purchased,
      ...(mutation.attributes ? { quantity: mutation.attributes.quantity, unit: mutation.attributes.unit } : {}),
    } : {}),
    ...(mutation.kind === 'add' && mutation.createdAt !== undefined
      ? { created_at: new Date(mutation.createdAt).toISOString() } : {}),
  }
}

