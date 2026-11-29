import type { SupabaseClient } from '@supabase/supabase-js'

// Entity UUIDs and the domain-separated hash key have different contracts.
// The latter is a PostgreSQL uuid containing 128 unmodified SHA-256 bits,
// not an RFC-versioned random UUID. Never change its version/variant bits.
const entityUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const hashUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const error = () => new Error('Неподтверждённое исходное состояние операции')
const obj = (raw: unknown): Record<string, unknown> => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw error()
  return raw as Record<string, unknown>
}
const entityId = (raw: unknown): string => {
  if (typeof raw !== 'string' || !entityUuid.test(raw)) throw error()
  return raw
}
const integer = (raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw error()
  return raw
}
const stamp = (raw: unknown): string => {
  if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) throw error()
  return raw
}
const name = (raw: unknown): string => {
  if (typeof raw !== 'string' || !raw.trim()) throw error()
  return raw
}

export type ListOriginItem = Readonly<{
  id: string; version: number; name: string; purchased: boolean
  quantity: number | null; unit: string | null; createdAt: string
}>
export type ListOrigin = Readonly<{
  ownerId: string; listId: string; marker: string; issuedAt: string
  snapshot: Readonly<{
    kind: 'permanent' | 'oneoff'; name: string; revision: number
    items: readonly ListOriginItem[]
  }>
}>
export type ListIntentIdentity = Readonly<{
  ownerId: string; listId: string; marker: string; nonce: string; operationId: string
}>
export type ListIntentStatus =
  | { operationId: string; state: 'unknown' }
  | { operationId: string; state: 'pending' | 'conflict' | 'partial' | 'done' | 'cancelled'; effects: number; terminalAt: string | null }

/** Parse the exact 048 server envelope, without replacing local projected data. */
export function parseListOrigin(raw: unknown, ownerId: string, listId: string): ListOrigin {
  const row = obj(raw)
  if (row.owner_id !== entityId(ownerId) || row.list_id !== entityId(listId)) throw error()
  const snapshot = obj(row.snapshot)
  if (snapshot.kind !== 'permanent' && snapshot.kind !== 'oneoff') throw error()
  if (!Array.isArray(snapshot.items)) throw error()
  const ids = new Set<string>()
  const items = snapshot.items.map((raw: unknown): ListOriginItem => {
    const item = obj(raw)
    const id = entityId(item.id)
    if (ids.has(id) || typeof item.purchased !== 'boolean' ||
        (item.quantity !== null && (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0)) ||
        (item.unit !== null && (typeof item.unit !== 'string' || !item.unit.trim()))) throw error()
    ids.add(id)
    return Object.freeze({ id, version: integer(item.version), name: name(item.name), purchased: item.purchased,
      quantity: item.quantity as number | null, unit: item.unit as string | null, createdAt: stamp(item.created_at) })
  })
  return Object.freeze({ ownerId, listId, marker: entityId(row.marker), issuedAt: stamp(row.issued_at),
    snapshot: Object.freeze({ kind: snapshot.kind, name: name(snapshot.name), revision: integer(snapshot.revision),
      items: Object.freeze(items) }) })
}

/** Only create for a new intention. A durable retry must reuse the saved tuple. */
export async function listIntentIdentity(origin: Pick<ListOrigin, 'ownerId' | 'listId' | 'marker'>, nonce: string): Promise<ListIntentIdentity> {
  const ownerId = entityId(origin.ownerId)
  const listId = entityId(origin.listId)
  const marker = entityId(origin.marker)
  entityId(nonce)
  const bytes = new TextEncoder().encode(['shoppingapp-list-v2', ownerId, marker, nonce].join(':'))
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(digest.subarray(0, 16), x => x.toString(16).padStart(2, '0')).join('')
  const operationId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  return Object.freeze({ ownerId, listId, marker, nonce, operationId })
}

export function parseListIntentStatus(raw: unknown, operationId: string): ListIntentStatus {
  const row = obj(raw)
  if (!hashUuid.test(operationId) || row.operation_id !== operationId) throw error()
  const state = row.state
  if (state === 'unknown') {
    // Absence is not a zero-effect receipt, including after server GC.
    if ('effects' in row || 'terminal_at' in row) throw error()
    return { operationId, state }
  }
  if (state !== 'pending' && state !== 'conflict' && state !== 'partial' &&
      state !== 'done' && state !== 'cancelled') throw error()
  const effects = integer(row.effects)
  const terminal = state === 'done' || state === 'cancelled'
  if ((state === 'cancelled' && effects !== 0) || (state === 'partial' && effects === 0) ||
      (!terminal && row.terminal_at !== null)) throw error()
  return { operationId, state, effects, terminalAt: terminal ? stamp(row.terminal_at) : null }
}

const assertActive = (isActive: () => boolean) => {
  if (!isActive()) throw new Error('Аккаунт изменился')
}

/** Preparatory RPC adapter, deliberately not wired to the active 047 worker.
 * A caller may use this only at a server-confirmed snapshot boundary.
 * It does not infer a new origin for a previously created intention.
 */
export async function captureListOrigin(client: Pick<SupabaseClient, 'rpc'>, ownerId: string, listId: string,
  isActive: () => boolean): Promise<ListOrigin> {
  assertActive(isActive)
  entityId(ownerId)
  entityId(listId)
  const { data, error: serverError } = await client.rpc('capture_e4_list_origin_v2', { p_list: listId })
  assertActive(isActive)
  if (serverError) throw serverError
  return parseListOrigin(data, ownerId, listId)
}

/** Preparatory atomic pair capture for the existing merge coordinator. */
export async function captureMergeOrigins(client: Pick<SupabaseClient, 'rpc'>, ownerId: string,
  sourceListId: string, targetListId: string, isActive: () => boolean): Promise<Readonly<{ source: ListOrigin; target: ListOrigin }>> {
  assertActive(isActive)
  entityId(ownerId)
  entityId(sourceListId)
  entityId(targetListId)
  if (sourceListId === targetListId) throw error()
  const { data, error: serverError } = await client.rpc('capture_e4_merge_origins_v2', {
    p_source: sourceListId, p_target: targetListId,
  })
  assertActive(isActive)
  if (serverError) throw serverError
  const row = obj(data)
  const source = parseListOrigin(row.source, ownerId, sourceListId)
  const target = parseListOrigin(row.target, ownerId, targetListId)
  if (source.marker === target.marker) throw error()
  return Object.freeze({ source, target })
}

/** Status never claims an intention or refreshes its marker. */
export async function inspectListIntent(client: Pick<SupabaseClient, 'rpc'>, identity: ListIntentIdentity,
  isActive: () => boolean): Promise<ListIntentStatus> {
  assertActive(isActive)
  const expected = await listIntentIdentity(identity, identity.nonce)
  if (expected.operationId !== identity.operationId) throw error()
  assertActive(isActive)
  const { data, error: serverError } = await client.rpc('inspect_e4_list_intent_v2', {
    p_marker: expected.marker, p_operation: expected.operationId, p_nonce: expected.nonce,
  })
  assertActive(isActive)
  if (serverError) throw serverError
  return parseListIntentStatus(data, expected.operationId)
}

/** Saved immutable payload; a retry must not rebuild it from current rows. */
export type SavedListIntent = Readonly<{identity:ListIntentIdentity;payload:Readonly<Record<string,unknown>>}>
type ReceiptRow=Readonly<Record<string,unknown>>
export type ListIntentReceipt=Extract<ListIntentStatus,{state:'unknown'}> |
  (Exclude<ListIntentStatus,{state:'unknown'}>&{objects:readonly ReceiptRow[];lists:readonly ReceiptRow[];
    conflicts:readonly ReceiptRow[];decisions:readonly ReceiptRow[]})

function receiptScopes(saved:SavedListIntent):string[] {
  const {identity,payload}=saved
  const source=obj(payload.source)
  if(source.list_id!==entityId(identity.listId)||source.marker!==entityId(identity.marker)||payload.nonce!==entityId(identity.nonce))
    throw error()
  if(!['marked_only','all_purchased','none_purchased','archive_purchased','delete_list','merge'].includes(String(payload.mode))) throw error()
  obj(payload.expected); obj(payload.item_dependencies)
  if(payload.mode!=='merge'){
    if('target' in payload||'merge_choices' in payload) throw error()
    return [identity.listId]
  }
  const target=obj(payload.target), targetId=entityId(target.list_id)
  if(targetId===identity.listId||entityId(target.marker)===identity.marker) throw error()
  obj(payload.merge_choices)
  return [identity.listId,targetId]
}

/** No receipt projection may affect a different list or account. The
 * snapshots are retained for subsequent domain-specific reconciliation. */
export function parseListIntentReceipt(raw:unknown,saved:SavedListIntent):ListIntentReceipt {
  const scopes=receiptScopes(saved), row=obj(raw)
  const status=parseListIntentStatus(raw,saved.identity.operationId)
  if(status.state==='unknown'){
    if(['objects','lists','conflicts','decisions'].some(key=>key in row)) throw error()
    return status
  }
  const rows=(key:string,id:string,scope:boolean):readonly ReceiptRow[]=>{
    const array=row[key]
    if(!Array.isArray(array)) throw error()
    const seen=new Set<string>()
    return Object.freeze(array.map(value=>{
      const r=obj(value), keyId=r[id]
      if(typeof keyId!=='string'||!(id==='decision_id'?hashUuid:entityUuid).test(keyId)||seen.has(keyId)) throw error()
      if(scope&&!scopes.includes(entityId(r.list_id))) throw error()
      if('owner_id' in r||'operation_id' in r) throw error()
      seen.add(keyId)
      return Object.freeze(structuredClone(r))
    }))
  }
  const objects=rows('objects','item_id',true), lists=rows('lists','list_id',true)
  const conflicts=rows('conflicts','conflict_id',true), decisions=rows('decisions','decision_id',false)
  for(const r of objects){
    if(integer(r.final_version)<integer(r.base_version)||!['archived','deleted','preserved','moved','reconciled'].includes(String(r.outcome))||
       !['applied','equivalent','archive_priority','resolved'].includes(String(r.provenance))) throw error()
    obj(r.base_snapshot);obj(r.final_snapshot)
    if(r.archive_id!==null)entityId(r.archive_id)
    if((r.outcome==='archived')!==(r.archive_id!==null)||(r.archive_id===null)!==(r.archive_ordinal===null))throw error()
    if(r.archive_ordinal!==null)integer(r.archive_ordinal)
    if((r.outcome==='moved')!==(r.destination_item_id!==null)||(r.destination_item_id===null)!==(r.destination_list_id===null))throw error()
    if(r.destination_item_id!==null&&(entityId(r.destination_item_id)===r.item_id||!scopes.includes(entityId(r.destination_list_id))))throw error()
  }
  for(const r of lists){
    if(integer(r.final_revision)<integer(r.base_revision)||!['preserved','deleted','merged','reconciled'].includes(String(r.outcome))||
       !['applied','equivalent','resolved'].includes(String(r.provenance)))throw error()
    obj(r.final_snapshot)
    if((r.outcome==='merged')!==(r.target_list_id!==null)||
       (r.target_list_id!==null&&(!scopes.includes(entityId(r.target_list_id))||r.target_list_id===r.list_id)))throw error()
  }
  for(const r of conflicts){
    if(integer(r.revision)===0||!['item','list'].includes(String(r.subject_kind))||
       (r.subject_kind==='list'&&r.subject_id!==r.list_id)||!Array.isArray(r.choices)||!r.choices.length||
       r.choices.some(v=>typeof v!=='string'||!v)||new Set(r.choices).size!==r.choices.length)throw error()
    entityId(r.subject_id);obj(r.observed)
  }
  for(const r of decisions){
    if(integer(r.conflict_revision)===0||typeof r.choice!=='string'||!r.choice)throw error()
    entityId(r.conflict_id);obj(r.details)
    if((r.choice==='restore_list')!==(r.new_list_id!==null)||(r.choice==='restore_purchase')!==(r.new_item_id!==null))throw error()
    if(r.new_list_id!==null&&scopes.includes(entityId(r.new_list_id)))throw error()
    if(r.new_item_id!==null)entityId(r.new_item_id)
    if(r.result!==null){
      const result=obj(r.result)
      if(result.choice!==r.choice||(r.new_list_id!==null&&result.new_list_id!==r.new_list_id)||
         (r.new_item_id!==null&&result.new_item_id!==r.new_item_id))throw error()
    }
  }
  if((status.state==='done'||status.state==='cancelled')&&(conflicts.length||decisions.some(r=>r.result===null)))throw error()
  return {...status,objects,lists,conflicts,decisions}
}

export type ListIntentDecision=Readonly<{conflictId:string;revision:number;nonce:string;choice:string;details:Readonly<Record<string,unknown>>}>
/** Transport only. Successful HTTP is not terminal success; the existing
 * durable worker must decide the next action from the validated receipt. */
export function createListIntentTransport(client:Pick<SupabaseClient,'rpc'>,ownerId:string,isActive:()=>boolean){
  async function send(saved:SavedListIntent,action:'inspect'|'apply'|'cancel'|'resolve',decision?:ListIntentDecision):Promise<ListIntentReceipt>{
    assertActive(isActive)
    if(saved.identity.ownerId!==entityId(ownerId))throw error()
    const request=structuredClone(saved), choice=decision===undefined?undefined:structuredClone(decision)
    receiptScopes(request)
    const identity=await listIntentIdentity(request.identity,request.identity.nonce)
    if(identity.operationId!==request.identity.operationId)throw error()
    assertActive(isActive)
    const base={p_marker:identity.marker,p_operation:identity.operationId}
    let rpc:string, args:Record<string,unknown>
    if(action==='inspect'){rpc='inspect_e4_list_receipt_v2';args={...base,p_nonce:identity.nonce}}
    else if(action==='resolve'){
      if(!choice||integer(choice.revision)===0)throw error()
      rpc='resolve_e4_list_conflict_v2'
      args={...base,p_nonce:identity.nonce,p_conflict:entityId(choice.conflictId),p_revision:choice.revision,
        p_decision_nonce:entityId(choice.nonce),p_choice:name(choice.choice),p_details:obj(choice.details)}
    }else{
      rpc=action==='apply'?'apply_e4_list_intent_v2':'cancel_e4_list_intent_v2'
      args={...base,p_payload:request.payload}
    }
    const {data,error:serverError}=await client.rpc(rpc,args)
    assertActive(isActive)
    if(serverError)throw serverError
    const receipt=parseListIntentReceipt(data,request)
    if(action!=='inspect'&&receipt.state==='unknown')throw error()
    return receipt
  }
  return {inspect:(saved:SavedListIntent)=>send(saved,'inspect'),apply:(saved:SavedListIntent)=>send(saved,'apply'),
    cancel:(saved:SavedListIntent)=>send(saved,'cancel'),resolve:(saved:SavedListIntent,d:ListIntentDecision)=>send(saved,'resolve',d)}
}
