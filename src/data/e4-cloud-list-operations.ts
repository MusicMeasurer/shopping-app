import type { SupabaseClient } from '@supabase/supabase-js'
import { isListSymbol } from '../domain/list-symbols'
import type { CloudListMetadata } from './e4-cloud-list-metadata'
import type { Storage,LocalListChange } from './storage'
import { inspectRemovalEvidence,type RemovalEvidence } from './list-intent-origin'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type CloudListChange =
  | { action: 'rename'; name: string }
  | { action: 'kind'; kind: 'permanent' | 'oneoff' }
  | { action: 'reorder'; position: number }
  | { action: 'symbol'; symbol: string }

/** Reordering still requires the separate peer-scope check. */
export function metadataIntentOutcome(change:CloudListChange,before:Pick<CloudListMetadata,'name'|'kind'|'symbol'>,
  current:CloudListMetadata|undefined):'satisfied'|'unchanged'|'different' {
  if(!current||change.action==='reorder')return 'different'
  const field=change.action==='rename'?'name':change.action
  const desired=change.action==='rename'?change.name.trim():change.action==='kind'?change.kind:change.symbol
  if(current[field]===desired)return 'satisfied'
  return current[field]===before[field]?'unchanged':'different'
}

/**
 * Fail-closed client contract for the reviewed versioned metadata RPC.
 * Caller must durably persist the operation UUID before invoking this adapter.
 * This adapter is deliberately not wired into UI until the server RPC and
 * account-scoped operation queue pass hosted security/replay checks.
 */
export async function sendCloudListChange(
  client: Pick<SupabaseClient, 'rpc'>,
  list: CloudListMetadata,
  operationId: string,
  change: CloudListChange,
): Promise<CloudListMetadata> {
  if (!uuid.test(operationId) || !uuid.test(list.id) || !uuid.test(list.ownerId) ||
      !Number.isSafeInteger(list.revision) || list.revision < 0)
    throw new Error('Invalid list operation identity')
  const args: Record<string, unknown> = {
    p_operation: operationId, p_list: list.id, p_expected_revision: list.revision,
    p_name: null, p_kind: null, p_position: null,
  }
  if (change.action === 'rename') {
    if (change.name.trim().length < 1 || change.name.trim().length > 120) throw new Error('Invalid list name')
    args.p_name = change.name.trim()
  } else if (change.action === 'kind') {
    if (change.kind !== 'permanent' && change.kind !== 'oneoff') throw new Error('Invalid list kind')
    args.p_kind = change.kind
  } else if (change.action === 'reorder') {
    if (!Number.isSafeInteger(change.position) || change.position < 0) throw new Error('Invalid list position')
    args.p_position = change.position
  } else if (change.action === 'symbol') {
    if (!isListSymbol(change.symbol)) throw new Error('Invalid list symbol')
  } else throw new Error('Unknown list mutation')

  const { data, error } = change.action === 'symbol'
    ? await client.rpc('apply_e4_list_symbol_v2', {p_operation: operationId, p_list: list.id, p_expected_revision: list.revision, p_symbol: change.symbol})
    : await client.rpc('apply_e4_list_metadata', args)
  if (error) throw error
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unverified list receipt')
  const receipt = data as Record<string, unknown>
  // The server's receipt is NOT a substitute for a fresh owner-scoped read.
  if (receipt.operation_id !== operationId || receipt.list_id !== list.id ||
      !Number.isSafeInteger(receipt.revision) ||
      (receipt.revision as number) !== list.revision + 1 ||
      typeof receipt.name !== 'string' || !receipt.name.trim() ||
      (receipt.kind !== 'permanent' && receipt.kind !== 'oneoff') ||
      !Number.isSafeInteger(receipt.position) || (receipt.position as number) < 0 ||
      (change.action === 'rename' && receipt.name !== change.name.trim()) ||
      (change.action === 'kind' && receipt.kind !== change.kind) ||
      (change.action === 'reorder' && receipt.position !== change.position) ||
      (receipt.symbol !== undefined && !isListSymbol(receipt.symbol)) ||
      (change.action === 'symbol' && (receipt.symbol !== change.symbol || receipt.name !== list.name || receipt.kind !== list.kind || receipt.position !== list.position)))
    throw new Error('Unverified list revision')
  return { ...list, revision: receipt.revision as number,
    name: receipt.name, kind: receipt.kind as 'permanent' | 'oneoff',
    position: receipt.position as number,
    ...(isListSymbol(receipt.symbol) ? { symbol: receipt.symbol } : {}),
  }
}

/** Candidate handler for a missing list on 048. Retain the original type,
 * rename/reorder intention with the evidence; never recreate a list by name. */
export async function retainLateCloudListChange(storage:Pick<Storage,'readAccountListOrigin'|'retainLateListChange'>,
  client:Pick<SupabaseClient,'rpc'>,accountId:string,change:LocalListChange,isActive:()=>boolean){
  if(!isActive())throw new Error('Аккаунт изменился')
  const origin=await storage.readAccountListOrigin(accountId,change.localListId)
  if(!isActive())throw new Error('Аккаунт изменился')
  const evidence:RemovalEvidence=origin&&origin.listId===change.remoteListId?
    await inspectRemovalEvidence(client,accountId,origin,null,isActive):
    {status:'unknown',listId:change.remoteListId,itemId:null,expired:null}
  if(!isActive())throw new Error('Аккаунт изменился')
  if(evidence.status==='active'&&!evidence.expired)return false
  return storage.retainLateListChange(accountId,change,evidence)
}
