import type { SupabaseClient } from '@supabase/supabase-js'
import { cloudListSortEnabled } from '../domain/list-sort'
import { isListSymbol } from '../domain/list-symbols'
import { parseCloudListMetadata, type CloudListMetadata } from './e4-cloud-list-metadata'

// 059 stays disabled until 057/058/059 and semantic v2 are verified.
export function cloudListEquivalenceEnabled():boolean {
  return import.meta.env.VITE_CLOUD_LIST_EQUIVALENCE==='true' && cloudListSortEnabled() &&
    (import.meta.env.VITE_SYNC_EVENTS==='true' ||
      import.meta.env.VITE_SUPABASE_URL==='https://gmrqeubhotjpmtwokfeq.supabase.co')
}

type ListKind = CloudListMetadata['kind']
export interface ListCreationProperties { name: string; kind: ListKind; symbol: string }
export interface ListCreationIntent extends ListCreationProperties { accountId: string; operationId: string }
export interface ListCreationCandidate extends ListCreationProperties { id: string; revision: number }
export type ListCreationChoice = 'keep_existing' | 'apply_incoming' | 'separate' | 'adopt_equivalent' | 'create'
export interface ListCreationDecision {
  operationId: string; conflictOperationId: string; expected: ListCreationCandidate | null
  choice: ListCreationChoice; newName?: string
}
export interface ListCreationReceipt {
  operationId: string; conflictOperationId: string | null
  outcome: 'created' | 'equivalent' | 'conflict' | 'adopted'
  incoming: ListCreationProperties; candidate: ListCreationCandidate; metadata: CloudListMetadata
}
export interface ListCreationRejection {
  operationId:string; conflictOperationId:string; ownerId:string
  incoming:ListCreationProperties; candidate:ListCreationCandidate|null
  reason:'changed'|'occupied'
}
export class ListCreationRejectedError extends Error {
  constructor(readonly rejection:ListCreationRejection) {
    super(rejection.reason==='occupied'?'Имя уже занято. Выберите другое.':'Список изменился. Повторите сверку.')
    this.name='ListCreationRejectedError'
  }
}
export type ListCreationReview =
  | { kind: 'open'; candidate: ListCreationCandidate | null }
  | { kind: 'resolved'; receipt: ListCreationReceipt }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Match the existing list-name rule, not the item-name whitespace rule.
export const listEquivalenceNameKey = (name: string) => name.trim().toLowerCase()
export function sameListProperties(a: ListCreationProperties, b: ListCreationProperties) {
  return listEquivalenceNameKey(a.name) === listEquivalenceNameKey(b.name) &&
    a.kind === b.kind && a.symbol === b.symbol
}
export function firstFreeListConflictName(name: string, occupied: readonly string[]): string {
  const keys = new Set([...occupied, name].map(listEquivalenceNameKey))
  for (let i=2; ; i++) {
    const suffix = ' (' + i + ')'
    const base = name.trim().slice(0,120-suffix.length).replace(/[\uD800-\uDBFF]$/u,'').trimEnd()
    const candidate = base + suffix
    if (!keys.has(listEquivalenceNameKey(candidate))) return candidate
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid list creation receipt')
  return value as Record<string, unknown>
}
function properties(value: unknown): ListCreationProperties {
  const row=record(value)
  if (typeof row.name!=='string' || !row.name.trim() || row.name.trim().length>120 ||
      (row.kind!=='permanent'&&row.kind!=='oneoff') || !isListSymbol(row.symbol))
    throw new Error('Invalid list creation properties')
  return {name:row.name,kind:row.kind,symbol:row.symbol}
}
function snapshot(value: unknown): ListCreationCandidate {
  const row=record(value)
  if (typeof row.id!=='string'||!uuid.test(row.id)||!Number.isSafeInteger(row.revision)||(row.revision as number)<0)
    throw new Error('Invalid list creation candidate')
  return {...properties(row),id:row.id,revision:row.revision as number}
}
function exactProperties(a:ListCreationProperties,b:ListCreationProperties) {
  return a.name===b.name&&a.kind===b.kind&&a.symbol===b.symbol
}
function assertIntent(intent:ListCreationIntent) {
  properties(intent)
  if (!uuid.test(intent.accountId)||!uuid.test(intent.operationId)||intent.name!==intent.name.trim())
    throw new Error('Invalid list creation identity')
}
export function assertListCreationDecision(intent:ListCreationIntent,decision:ListCreationDecision) {
  if (!uuid.test(decision.operationId)||decision.operationId===intent.operationId||
      decision.conflictOperationId!==intent.operationId) throw new Error('Invalid list creation decision identity')
  const expected=decision.expected===null?null:snapshot(decision.expected)
  if (expected&&listEquivalenceNameKey(expected.name)!==listEquivalenceNameKey(intent.name))
    throw new Error('Invalid list creation decision candidate')
  const equal=expected!==null&&sameListProperties(intent,expected)
  const choice=decision.choice
  if (choice==='create'?expected!==null:choice==='adopt_equivalent'?!equal:
      !expected||equal||!['keep_existing','apply_incoming','separate'].includes(choice))
    throw new Error('Invalid list creation decision choice')
  if (choice==='separate') {
    const name=decision.newName
    if (typeof name!=='string'||name!==name.trim()||!name||name.length>120||
        listEquivalenceNameKey(name)===listEquivalenceNameKey(intent.name))
      throw new Error('Invalid alternate list name')
  } else if (decision.newName!==undefined) throw new Error('Unexpected alternate list name')
}

export function parseListCreationReceipt(raw:unknown,intent:ListCreationIntent,decision?:ListCreationDecision):ListCreationReceipt {
  assertIntent(intent)
  if (decision) assertListCreationDecision(intent,decision)
  const row=record(raw), incoming=properties(row.incoming), candidate=snapshot(row.candidate)
  const operationId=decision?.operationId??intent.operationId
  const conflictOperationId=decision?intent.operationId:null
  if (row.operation_id!==operationId||row.owner_id!==intent.accountId||
      row.conflict_operation_id!==conflictOperationId||!exactProperties(incoming,intent))
    throw new Error('List creation receipt identity mismatch')
  const outcome=row.outcome
  if (outcome!=='created'&&outcome!=='equivalent'&&outcome!=='conflict'&&outcome!=='adopted')
    throw new Error('Invalid list creation outcome')
  const [metadata]=parseCloudListMetadata([{
    id:row.list_id,owner_id:row.owner_id,name:row.name,kind:row.kind,symbol:row.symbol,
    position:row.position,revision:row.revision,sort_mode:row.sort_mode,sort_revision:row.sort_revision
  }],intent.accountId)
  if (metadata.id!==candidate.id||metadata.revision!==candidate.revision||
      metadata.name!==candidate.name||metadata.kind!==candidate.kind||metadata.symbol!==candidate.symbol||
      metadata.sortMode===undefined||metadata.sortRevision===undefined)
    throw new Error('List creation candidate mismatch')
  const sameName=listEquivalenceNameKey(candidate.name)===listEquivalenceNameKey(intent.name)
  const same=sameListProperties(candidate,intent)
  const fresh=(name:string)=>outcome==='created'&&candidate.name===name&&candidate.kind===intent.kind&&
    candidate.symbol===intent.symbol&&candidate.revision===0&&metadata.sortMode==='recent'&&metadata.sortRevision===0
  if (!decision) {
    if (!(fresh(intent.name)||outcome==='equivalent'&&same||outcome==='conflict'&&sameName&&!same))
      throw new Error('Unconfirmed list creation outcome')
  } else {
    const expected=decision.expected
    const unchanged=!!expected&&candidate.id===expected.id&&candidate.revision===expected.revision&&exactProperties(candidate,expected)
    const valid=decision.choice==='create'?fresh(intent.name):
      decision.choice==='separate'?fresh(decision.newName!)&&candidate.id!==expected!.id:
      decision.choice==='adopt_equivalent'?outcome==='equivalent'&&unchanged:
      decision.choice==='keep_existing'?outcome==='adopted'&&unchanged:
      outcome==='adopted'&&candidate.id===expected!.id&&candidate.revision===expected!.revision+1&&
        candidate.name===expected!.name&&candidate.kind===intent.kind&&candidate.symbol===intent.symbol
    if (!valid) throw new Error('Unconfirmed list conflict decision')
  }
  return {operationId,conflictOperationId,outcome,incoming,candidate,metadata}
}

export async function createEquivalentCloudList(client:Pick<SupabaseClient,'rpc'>,intent:ListCreationIntent) {
  assertIntent(intent)
  const {data,error}=await client.rpc('create_e4_list_equivalent_v2',{
    p_operation:intent.operationId,p_name:intent.name,p_kind:intent.kind,p_symbol:intent.symbol
  })
  if(error)throw error
  return parseListCreationReceipt(data,intent)
}
export function parseListCreationRejection(raw:unknown,intent:ListCreationIntent,decision:ListCreationDecision):ListCreationRejection {
  assertIntent(intent);assertListCreationDecision(intent,decision)
  const row=record(raw),incoming=properties(row.incoming)
  if(row.operation_id!==decision.operationId||row.conflict_operation_id!==intent.operationId||
    row.owner_id!==intent.accountId||row.outcome!=='rejected'||!exactProperties(incoming,intent)||
    (row.reason!=='changed'&&row.reason!=='occupied'))throw new Error('Invalid list decision rejection')
  const candidate=row.candidate===null?null:snapshot(row.candidate)
  if(candidate&&listEquivalenceNameKey(candidate.name)!==listEquivalenceNameKey(intent.name))
    throw new Error('Invalid list decision rejection candidate')
  const expected=decision.expected
  const unchanged=candidate===null?expected===null:!!expected&&candidate.id===expected.id&&
    candidate.revision===expected.revision&&exactProperties(candidate,expected)
  if(row.reason==='occupied'?decision.choice!=='separate'||!unchanged:unchanged)
    throw new Error('Invalid list decision rejection reason')
  return {operationId:decision.operationId,conflictOperationId:intent.operationId,ownerId:intent.accountId,
    incoming,candidate,reason:row.reason}
}

export async function resolveCloudListCreation(client:Pick<SupabaseClient,'rpc'>,intent:ListCreationIntent,decision:ListCreationDecision) {
  assertIntent(intent);assertListCreationDecision(intent,decision)
  const {data,error}=await client.rpc('resolve_e4_list_creation_conflict_v2',{
    p_operation:decision.operationId,p_conflict:intent.operationId,
    p_expected:decision.expected,p_choice:decision.choice,p_new_name:decision.newName??null
  })
  if(error)throw error
  if(data?.outcome==='rejected')throw new ListCreationRejectedError(parseListCreationRejection(data,intent,decision))
  return parseListCreationReceipt(data,intent,decision)
}
export async function inspectCloudListCreation(client:Pick<SupabaseClient,'rpc'>,intent:ListCreationIntent,decision?:ListCreationDecision):Promise<ListCreationReview> {
  assertIntent(intent)
  const {data,error}=await client.rpc('inspect_e4_list_creation_conflict_v2',{p_operation:intent.operationId})
  if(error)throw error
  const row=record(data)
  if(row.operation_id!==intent.operationId)throw new Error('List creation review identity mismatch')
  if(row.final!==undefined) {
    // A final historical receipt is never an authorization to rebind an
    // unrelated local operation; it must match the exact durable decision.
    if(!decision)throw new Error('Missing durable list creation decision')
    return {kind:'resolved',receipt:parseListCreationReceipt(row.final,intent,decision)}
  }
  if(!exactProperties(properties(row.incoming),intent))throw new Error('List creation review payload mismatch')
  const candidate=row.candidate===null?null:snapshot(row.candidate)
  if(candidate&&listEquivalenceNameKey(candidate.name)!==listEquivalenceNameKey(intent.name))
    throw new Error('List creation review candidate mismatch')
  return {kind:'open',candidate}
}

/** A receipt proves past execution, not that its target is still live.
 * Read exactly one owner-scoped row; never resurrect from historical data. */
export async function readListCreationTarget(client:Pick<SupabaseClient,'from'>,intent:ListCreationIntent,receipt:ListCreationReceipt){
  assertIntent(intent)
  if(receipt.metadata.ownerId!==intent.accountId||receipt.outcome==='conflict')throw new Error('Invalid list creation target')
  const {data,error}=await client.from('shopping_lists')
    .select('id,owner_id,name,kind,symbol,position,revision,sort_mode,sort_revision,updated_at')
    .eq('id',receipt.metadata.id).eq('owner_id',intent.accountId).is('deleted_at',null).maybeSingle()
  if(error)throw error
  if(!data)throw new Error('Список-получатель больше недоступен. Требуется сверка.')
  const [metadata]=parseCloudListMetadata([data],intent.accountId)
  if(metadata.id!==receipt.metadata.id||metadata.revision<receipt.metadata.revision||
    metadata.symbol===undefined||metadata.sortMode===undefined||metadata.sortRevision===undefined)
    throw new Error('List creation target changed')
  return metadata
}
