import type { SupabaseClient } from '@supabase/supabase-js'
import { itemNameKey } from '../domain/item-names'
import { isListSymbol } from '../domain/list-symbols'
import { listEquivalenceNameKey, sameListProperties, type ListCreationCandidate, type ListCreationProperties } from './e4-list-equivalence'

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
    kind: 'permanent' | 'oneoff'; name: string; revision: number; symbol?: string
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
  if (!Array.isArray(snapshot.items) || (snapshot.symbol !== undefined && !isListSymbol(snapshot.symbol))) throw error()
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
      ...(isListSymbol(snapshot.symbol) ? {symbol:snapshot.symbol} : {}), items: Object.freeze(items) }) })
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

export type ListRestoreAction='start'|'keep_existing'|'apply_incoming'|'separate'|'adopt_equivalent'|'create'
export type ListRestoreReview={incoming:ListCreationProperties;candidate:ListCreationCandidate|null;reason:'conflict'|'changed'|'occupied'}
function restoreProperties(raw:unknown):ListCreationProperties{
  const row=obj(raw)
  if(typeof row.name!=='string'||!row.name.trim()||row.name.length>120||
    (row.kind!=='permanent'&&row.kind!=='oneoff')||!isListSymbol(row.symbol))throw error()
  return {name:row.name,kind:row.kind,symbol:row.symbol}
}
function restoreCandidate(raw:unknown):ListCreationCandidate{
  const row=obj(raw)
  return {...restoreProperties(row),id:entityId(row.id),revision:integer(row.revision)}
}
function sameCandidate(a:ListCreationCandidate|null,b:ListCreationCandidate|null){
  return a===null||b===null?a===b:a.id===b.id&&a.revision===b.revision&&a.name===b.name&&a.kind===b.kind&&a.symbol===b.symbol
}
function validateRestoreIncoming(raw:unknown,saved:SavedListIntent){
  const incoming=restoreProperties(raw),source=obj(obj(saved.payload.expected).source)
  if(saved.payload.mode==='merge'||incoming.name!==source.name||incoming.kind!==source.kind||
    (source.symbol!==undefined&&incoming.symbol!==source.symbol))throw error()
  return incoming
}
export function parseListRestoreReview(conflict:ReceiptRow,saved:SavedListIntent):ListRestoreReview|undefined{
  if(conflict.restore_review===undefined)return undefined
  const row=obj(conflict.restore_review),incoming=validateRestoreIncoming(row.incoming,saved)
  const candidate=row.candidate===null?null:restoreCandidate(row.candidate)
  const source=obj(obj(conflict.observed)[saved.identity.listId])
  if(conflict.subject_kind!=='list'||conflict.list_id!==saved.identity.listId||source.deleted!==true||
    !(conflict.choices as string[]).includes('restore_list')||
    (candidate&&(candidate.id===saved.identity.listId||listEquivalenceNameKey(candidate.name)!==listEquivalenceNameKey(incoming.name)))||
    (row.reason!=='conflict'&&row.reason!=='changed'&&row.reason!=='occupied')||
    (row.reason==='conflict'||row.reason==='occupied')&&(!candidate||sameListProperties(candidate,incoming)))throw error()
  return {incoming,candidate,reason:row.reason}
}
function restoreDetails(raw:unknown){
  const details=obj(raw),action=details.action as ListRestoreAction
  if(details.restore_version!==1||!['start','keep_existing','apply_incoming','separate','adopt_equivalent','create'].includes(action)||
    Object.keys(details).some(key=>!['restore_version','action','expected','new_name'].includes(key))||
    (action==='start')===Object.hasOwn(details,'expected')||(action==='separate')!==Object.hasOwn(details,'new_name'))throw error()
  const expected=action==='start'?undefined:details.expected===null?null:restoreCandidate(details.expected)
  if(action==='create'&&expected!==null||action!=='start'&&action!=='create'&&!expected)throw error()
  const newName=action==='separate'?name(details.new_name):undefined
  if(newName!==undefined&&(newName!==newName.trim()||newName.length>120))throw error()
  return {action,expected,newName}
}
export function makeListRestoreDetails(saved:SavedListIntent,conflict:ReceiptRow,action:ListRestoreAction,newName?:string):Record<string,unknown>{
  const review=parseListRestoreReview(conflict,saved)
  if(conflict.subject_kind!=='list'||conflict.list_id!==saved.identity.listId||
    !(conflict.choices as string[]).includes('restore_list')||(action==='start')===!!review)throw error()
  const details={restore_version:1,action,...(review?{expected:review.candidate}:{}),
    ...(newName===undefined?{}:{new_name:newName.trim()})}
  const parsed=restoreDetails(details)
  if(review){
    const equal=review.candidate!==null&&sameListProperties(review.incoming,review.candidate)
    if(parsed.action==='create'?review.candidate!==null:parsed.action==='adopt_equivalent'?!equal:
      !review.candidate||equal||!['keep_existing','apply_incoming','separate'].includes(parsed.action))throw error()
    if(parsed.newName&&listEquivalenceNameKey(parsed.newName)===listEquivalenceNameKey(review.incoming.name))throw error()
  }
  return details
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
    parseListRestoreReview(r,saved)
  }
  for(const r of decisions){
    if(integer(r.conflict_revision)===0||typeof r.choice!=='string'||!r.choice)throw error()
    entityId(r.conflict_id);obj(r.details)
    if((r.choice==='restore_list')!==(r.new_list_id!==null)||(r.choice==='restore_purchase')!==(r.new_item_id!==null))throw error()
    if(r.new_list_id!==null&&scopes.includes(entityId(r.new_list_id)))throw error()
    if(r.new_item_id!==null)entityId(r.new_item_id)
    if(r.result!==null){
      const result=obj(r.result)
      if(result.choice!==r.choice)throw error()
      const details=obj(r.details)
      if(r.choice==='restore_list'&&details.restore_version===1){
        const {action,expected,newName}=restoreDetails(details),incoming=validateRestoreIncoming(result.incoming,saved)
        if(scopes.length!==1||result.subject_id!==scopes[0]||
          !lists.some(row=>row.list_id===scopes[0]&&row.outcome==='reconciled')||
          (expected&&listEquivalenceNameKey(expected.name)!==listEquivalenceNameKey(incoming.name)))throw error()
        const equivalent=Object.hasOwn(result,'equivalent_list_id')
        const actual=restoreCandidate(equivalent?result.equivalent_snapshot:result.restored_snapshot)
        if(scopes.includes(actual.id)||equivalent&&(actual.id===r.new_list_id||actual.id!==result.equivalent_list_id||
          Object.hasOwn(result,'new_list_id')||Object.hasOwn(result,'restored_snapshot'))||
          !equivalent&&(actual.id!==r.new_list_id||actual.id!==result.new_list_id||actual.revision!==0||
            Object.hasOwn(result,'equivalent_snapshot')))throw error()
        if(equivalent){
          if(action==='create'||action==='separate'||(action!=='start'&&(!expected||actual.id!==expected.id||actual.name!==expected.name)))throw error()
          if(action==='keep_existing'){
            if(!expected||sameListProperties(incoming,expected)||!sameCandidate(actual,expected))throw error()
          }else if(!sameListProperties(incoming,actual)||action==='apply_incoming'&&
            (!expected||sameListProperties(incoming,expected)||actual.revision!==expected.revision+1)||
            action==='adopt_equivalent'&&(!expected||!sameCandidate(actual,expected)))throw error()
        }else if(!['start','create','separate'].includes(action)||
          actual.kind!==incoming.kind||actual.symbol!==incoming.symbol||
          actual.name!==(action==='separate'?newName:incoming.name.trim())||
          expected?.id===actual.id||action==='separate'&&(!expected||sameListProperties(expected,incoming)||
            listEquivalenceNameKey(actual.name)===listEquivalenceNameKey(incoming.name)))throw error()
      }else if(r.new_list_id!==null){
        if(result.new_list_id!==r.new_list_id||'equivalent_list_id' in result||'equivalent_snapshot' in result)throw error()
      }else if('equivalent_item_id' in result||'equivalent_snapshot' in result){
        if(r.choice!=='restore_purchase'||scopes.length!==1||'new_item_id' in result)throw error()
        const actualId=entityId(result.equivalent_item_id),subject=entityId(result.subject_id)
        const actual=obj(result.equivalent_snapshot),details=obj(r.details)
        const expected=obj(obj(obj(saved.payload.expected).source).items)
        const base=obj(expected[subject])
        const recoveredName=typeof details.name==='string'?details.name:name(base.name)
        if(actualId===r.new_item_id||actualId===subject||integer(actual.version)<1||actual.deleted!==false||
          actual.purchased!==false||itemNameKey(name(actual.name))!==itemNameKey(recoveredName)||
          actual.quantity!==base.quantity||actual.unit!==(typeof base.unit==='string'?base.unit.trim():base.unit)||
          !objects.some(row=>row.item_id===subject&&row.list_id===scopes[0]&&row.outcome==='reconciled'))throw error()
      }else if(r.new_item_id!==null&&result.new_item_id!==r.new_item_id)throw error()
    }
  }
  if((status.state==='done'||status.state==='cancelled')&&(conflicts.length||decisions.some(r=>r.result===null)))throw error()
  if(status.effects===0&&(objects.some(r=>r.outcome!=='preserved')||
    lists.some(r=>r.outcome!=='preserved')))throw error()
  if(status.effects===0&&decisions.some(r=>r.result!==null&&
    (r.choice==='restore_list'||r.choice==='restore_purchase')))throw error()
  return {...status,objects,lists,conflicts,decisions}
}

export type ListIntentFence = Readonly<{operationId:string;fencedAt:string}>
type ListIntentFenceResponse = Readonly<{receipt:ListIntentReceipt;fence?:ListIntentFence}>

function parseListIntentFence(raw:unknown,saved:SavedListIntent):ListIntentFenceResponse{
  const row=obj(raw),receipt=parseListIntentReceipt(row.receipt,saved)
  if(row.status==='receipt'&&receipt.state!=='unknown')return {receipt}
  const sameScope=(actual:unknown,expected:unknown)=>{
    const scope=obj(actual),wanted=obj(expected)
    return Object.keys(scope).length===2&&scope.list_id===wanted.list_id&&scope.marker===wanted.marker
  }
  if(row.status!=='fenced'||row.owner_id!==saved.identity.ownerId||row.operation_id!==saved.identity.operationId||
    !sameScope(row.source,saved.payload.source)||
    (saved.payload.target===undefined?row.target!==null:!sameScope(row.target,saved.payload.target))||
    receipt.state==='done'||receipt.state==='cancelled')throw error()
  return {receipt,fence:{operationId:saved.identity.operationId,fencedAt:stamp(row.fenced_at)}}
}

export type ListIntentDecision=Readonly<{conflictId:string;revision:number;nonce:string;choice:string;details:Readonly<Record<string,unknown>>}>
/** Transport only. Successful HTTP is not terminal success; the existing
 * durable worker must decide the next action from the validated receipt. */
export function createListIntentTransport(client:Pick<SupabaseClient,'rpc'>,ownerId:string,isActive:()=>boolean){
  async function fence(saved:SavedListIntent):Promise<ListIntentFenceResponse>{
    const request=structuredClone(saved)
    assertActive(isActive)
    if(request.identity.ownerId!==entityId(ownerId))throw error()
    receiptScopes(request)
    const identity=await listIntentIdentity(request.identity,request.identity.nonce)
    if(identity.operationId!==request.identity.operationId)throw error()
    assertActive(isActive)
    const {data,error:serverError}=await client.rpc('fence_e4_list_intent_v2',{
      p_marker:identity.marker,p_operation:identity.operationId,p_payload:request.payload,
    })
    assertActive(isActive)
    if(serverError)throw serverError
    return parseListIntentFence(data,request)
  }
  async function send(saved:SavedListIntent,action:'inspect'|'apply'|'cancel'|'resolve'|'recheck',decision?:ListIntentDecision,conflict?:{id:string;revision:number}):Promise<ListIntentReceipt>{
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
    else if(action==='recheck'){
      if(!conflict||integer(conflict.revision)===0)throw error()
      rpc='recheck_e4_list_intent_v2'
      args={...base,p_nonce:identity.nonce,p_conflict:entityId(conflict.id),p_revision:conflict.revision}
    }else if(action==='resolve'){
      if(!choice||integer(choice.revision)===0)throw error()
      rpc=choice.choice==='restore_list'&&choice.details.restore_version===1?'resolve_e4_list_restore_v2':'resolve_e4_list_conflict_v2'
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
  return {fence,recheck:(saved:SavedListIntent,conflict:{id:string;revision:number})=>send(saved,'recheck',undefined,conflict),
    inspect:(saved:SavedListIntent)=>send(saved,'inspect'),apply:(saved:SavedListIntent)=>send(saved,'apply'),
    cancel:(saved:SavedListIntent)=>send(saved,'cancel'),resolve:(saved:SavedListIntent,d:ListIntentDecision)=>send(saved,'resolve',d)}
}

/** A v2 record lives inside the existing completion request or queued merge,
 * never in an additional operation queue. The local ID is the original nonce. */
export type ListIntentQueueState=Readonly<{
  saved:SavedListIntent
  generation:number
  delivery:'unsent'|'claimed'
  command?:Readonly<{action:'apply'|'cancel'|'resolve';decision?:ListIntentDecision}>
  receipt?:Exclude<ListIntentReceipt,{state:'unknown'}>
  unknown?:boolean
  fence?:ListIntentFence
}>
export type ListIntentMode='marked_only'|'all_purchased'|'none_purchased'|'archive_purchased'|'delete_list'|'merge'

/** Prepare exclusively from the persisted, previously confirmed origin.
 * A caller with pending dependencies must reconcile/prove its projection
 * before enqueueing; this helper does not refresh or infer a marker. */
export type OriginItemFields=Readonly<{version:number;name:string;purchased:boolean;quantity:number|null;unit:string|null}>
/** A candidate chain from actual ordinary mutation receipts, not proof of
 * a retained server effect. 048 independently verifies every operation ID
 * and the exact projected snapshot before executing a list intention. */
export type OriginItemStep=Readonly<{operationId:string;itemId:string;action:'add'|'update'|'delete';
  beforeVersion:number|null;afterVersion:number;listRevision:number;after:OriginItemFields|null}>
export function projectOriginItems(origin:ListOrigin,steps:readonly OriginItemStep[]=[]){
  const fields=(i:OriginItemFields):OriginItemFields=>({version:integer(i.version),name:name(i.name),
    purchased:i.purchased,quantity:i.quantity,unit:i.unit})
  const items=new Map(origin.snapshot.items.map(i=>[entityId(i.id),fields(i)]))
  const dependencies:Record<string,string[]>={}
  const revisions=new Map<string,number>(),seen=new Set<string>(),removed=new Set<string>()
  for(const step of steps){
    const id=entityId(step.itemId),op=entityId(step.operationId),before=items.get(id)
    if(seen.has(op)||removed.has(id)||integer(step.listRevision)<=(revisions.get(id)??origin.snapshot.revision)||
      step.beforeVersion!==(before?.version??null)||integer(step.afterVersion)!==(before?before.version+1:1)||
      !['add','update','delete'].includes(step.action)||(step.action==='add')!==!before||
      (step.action==='delete')!==(step.after===null))throw error()
    if(step.after){
      const after=fields(step.after)
      if(after.version!==step.afterVersion||typeof after.purchased!=='boolean'||
        (after.quantity!==null&&(!Number.isFinite(after.quantity)||after.quantity<=0))||
        (after.unit!==null&&(typeof after.unit!=='string'||!after.unit.trim())))throw error()
      items.set(id,after)
    }else{items.delete(id);removed.add(id)}
    seen.add(op);revisions.set(id,step.listRevision);(dependencies[id]??=[]).push(op)
  }
  return {expected:{name:origin.snapshot.name,kind:origin.snapshot.kind,items:Object.fromEntries(items)},dependencies}
}
export async function makeSavedListIntent(source:ListOrigin,nonce:string,mode:ListIntentMode,
  pair?:{target:ListOrigin;choices:Readonly<Record<string,unknown>>},
  steps?:{source:readonly OriginItemStep[];target?:readonly OriginItemStep[]}):Promise<SavedListIntent>{
  const sourceProjection=projectOriginItems(source,steps?.source)
  const targetProjection=pair?projectOriginItems(pair.target,steps?.target):undefined
  if(!pair&&steps?.target?.length)throw error()
  const dependencies:Record<string,Record<string,string[]>>={}
  if(Object.keys(sourceProjection.dependencies).length)dependencies[source.listId]=sourceProjection.dependencies
  if(pair&&targetProjection&&Object.keys(targetProjection.dependencies).length)dependencies[pair.target.listId]=targetProjection.dependencies
  const identity=await listIntentIdentity(source,nonce)
  if((mode==='merge')!==(pair!==undefined)||pair&&pair.target.ownerId!==source.ownerId)throw error()
  const payload:Record<string,unknown>={nonce,mode,source:{list_id:source.listId,marker:source.marker},
    item_dependencies:dependencies,expected:{source:sourceProjection.expected,...(targetProjection?{target:targetProjection.expected}:{})}}
  if(pair){payload.target={list_id:pair.target.listId,marker:pair.target.marker};payload.merge_choices=structuredClone(pair.choices)}
  const saved={identity,payload}
  receiptScopes(saved)
  return structuredClone(saved)
}

export async function initialListIntentQueue(saved:SavedListIntent,ownerId:string,nonce:string,
  sourceId:string,mode:ListIntentMode,targetId?:string):Promise<ListIntentQueueState>{
  const copy=structuredClone(saved), scopes=receiptScopes(copy)
  if(copy.identity.ownerId!==ownerId||copy.identity.nonce!==nonce||copy.payload.mode!==mode||
      scopes[0]!==sourceId||scopes[1]!==targetId)throw error()
  const identity=await listIntentIdentity(copy.identity,nonce)
  if(identity.operationId!==copy.identity.operationId)throw error()
  return {saved:copy,generation:0,delivery:'unsent'}
}

/** A local CAS generation fences delayed responses from earlier commands.
 * The caller persists the new generation BEFORE performing any RPC. */
export function stageListIntentCommand(queue:ListIntentQueueState,action:'apply'|'cancel'|'resolve',
  decision?:ListIntentDecision,admittedReplay=false):ListIntentQueueState{
  const receipt=queue.receipt
  if(queue.fence||receipt?.state==='done'||receipt?.state==='cancelled')throw error()
  const command={action,...(decision?{decision:structuredClone(decision)}:{})}
  if((action==='resolve')!==(decision!==undefined))throw error()
  if(action==='cancel'&&(queue.delivery==='unsent'||(receipt?.effects??0)>0))throw error()
  if(queue.unknown&&action==='apply'&&!admittedReplay)throw new Error('Исход операции неизвестен. Требуется явная сверка.')
  if(queue.command&&JSON.stringify(queue.command)===JSON.stringify(command))
    return {...queue,generation:queue.generation+1}
  if(action==='apply'&&(queue.delivery!=='unsent'||queue.unknown))throw error()
  if(action==='resolve'){
    if(queue.unknown||queue.command||!decision)throw error()
    entityId(decision.nonce);obj(decision.details)
    const conflict=receipt?.conflicts.find(c=>c.conflict_id===decision.conflictId&&c.revision===decision.revision)
    if(!conflict||!(conflict.choices as string[]).includes(decision.choice))throw error()
    if(decision.choice==='restore_list'&&decision.details.restore_version===1){
      const details=restoreDetails(decision.details)
      const expected=makeListRestoreDetails(queue.saved,conflict,details.action,details.newName)
      const expectedCandidate=restoreDetails(expected).expected
      if(details.expected===undefined?expectedCandidate!==undefined:expectedCandidate===undefined||!sameCandidate(details.expected,expectedCandidate))throw error()
    }else if(decision.choice==='restore_list'&&conflict.restore_review!==undefined)throw error()
  }
  if(action==='cancel'&&queue.command?.action==='resolve')throw error()
  return {...queue,delivery:'claimed',generation:queue.generation+1,command}
}

/** Retain a known receipt if an inspection yields unknown. An inspection
 * cannot by itself assert that a still-in-flight command was never applied.
 * Terminal done stays durable until domain reconciliation, not merely HTTP. */
export function recordListIntentReceipt(queue:ListIntentQueueState,incoming:ListIntentReceipt,
  source:'inspect'|'apply'|'cancel'|'resolve'):ListIntentQueueState{
  if(queue.delivery!=='claimed'||source!=='inspect'&&source!==queue.command?.action)throw error()
  const raw=incoming.state==='unknown'?{operation_id:incoming.operationId,state:incoming.state}:
    {operation_id:incoming.operationId,state:incoming.state,effects:incoming.effects,terminal_at:incoming.terminalAt,
      objects:incoming.objects,lists:incoming.lists,conflicts:incoming.conflicts,decisions:incoming.decisions}
  const receipt=parseListIntentReceipt(raw,queue.saved), previous=queue.receipt
  if(receipt.state==='unknown'){
    if(source!=='inspect'||previous?.state==='done'||previous?.state==='cancelled')throw error()
    return {...queue,generation:queue.generation+1,unknown:true}
  }
  if(previous&&(receipt.effects<previous.effects||
      (previous.state==='done'||previous.state==='cancelled')&&JSON.stringify(previous)!==JSON.stringify(receipt)))throw error()
  // Results are immutable cumulative evidence. A subsequent partial
  // receipt may add results, never remove or replace earlier ones.
  const canonical=(value:unknown):string=>value!==null&&typeof value==='object'&&!Array.isArray(value)?
    '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}':
    JSON.stringify(value)
  if(previous&&(['objects','lists'] as const).some(kind=>previous[kind].some(old=>
    !receipt[kind].some(now=>canonical(old)===canonical(now)))))throw error()
  if(previous&&previous.decisions.some(old=>old.result!==null&&
    !receipt.decisions.some(now=>canonical(old)===canonical(now))))throw error()
  if(previous&&receipt.conflicts.some(c=>previous.conflicts.some(old=>old.conflict_id===c.conflict_id&&Number(old.revision)>Number(c.revision))))throw error()
  const pendingDecision=queue.command?.decision
  // The parent lock makes a non-pending apply receipt authoritative. A
  // superseded conflict revision cannot execute the older pending choice.
  const settled=receipt.state==='done'||receipt.state==='cancelled'||source!=='inspect'||
    queue.command?.action==='apply'&&receipt.state!=='pending'||
    queue.command?.action==='cancel'&&receipt.effects>0||
    queue.command?.action==='resolve'&&pendingDecision!==undefined&&receipt.state!=='pending'&&
      !receipt.conflicts.some(c=>c.conflict_id===pendingDecision.conflictId&&Number(c.revision)<=pendingDecision.revision)
  return {...queue,generation:queue.generation+1,receipt,unknown:false,...(settled?{command:undefined}:{})}
}

/** Read-only, scope-bound evidence from 048. Unknown is never a tombstone
 * proof, even if a stale archive entry or a missing active item exists. */
export type RemovalEvidence =
  | {status:'unknown';listId:string;itemId:string|null;expired:boolean|null}
  | {status:'active';listId:string;itemId:string|null;expired:boolean;version:number;kind?:'permanent'|'oneoff'}
  | {status:'archived';listId:string;itemId:string;expired:boolean;version:number;evidenceOperationId:string;archiveId:string;archiveOrdinal:number}
  | {status:'deleted';listId:string;itemId:string|null;expired:boolean;version:number;evidenceOperationId:string}
  | {status:'moved';listId:string;itemId:string;expired:boolean;version:number;evidenceOperationId:string;destinationListId:string;destinationItemId:string}
  | {status:'merged';listId:string;itemId:null;expired:boolean;version:number;evidenceOperationId:string;targetListId:string}
export function parseRemovalEvidence(raw:unknown,listId:string,itemId:string|null):RemovalEvidence{
  entityId(listId);if(itemId!==null)entityId(itemId)
  const row=obj(raw)
  if(row.status==='unknown'&&Object.keys(row).length===1)return {status:'unknown',listId,itemId,expired:null}
  if(row.list_id!==listId||row.item_id!==itemId||typeof row.expired!=='boolean')throw error()
  const common={listId,itemId,expired:row.expired}
  if(row.status==='unknown'){
    if(Object.keys(row).some(k=>!['status','list_id','item_id','expired'].includes(k)))throw error()
    return {...common,status:'unknown'}
  }
  const version=integer(itemId===null?row.revision:row.version)
  if(row.status==='active'){
    if(itemId===null&&row.kind!=='permanent'&&row.kind!=='oneoff')throw error()
    return {...common,status:'active',version,...(itemId===null?{kind:row.kind as 'permanent'|'oneoff'}:{})}
  }
  const evidenceOperationId=row.evidence_operation_id
  if(typeof evidenceOperationId!=='string'||!hashUuid.test(evidenceOperationId))throw error()
  const proof={...common,version,evidenceOperationId}
  if(row.status==='deleted'){
    if(row.destination_list_id!=null||row.destination_item_id!=null||row.target_list_id!=null)throw error()
    return {...proof,status:'deleted'}
  }
  if(row.status==='archived'&&itemId!==null)return {...proof,itemId,status:'archived',
    archiveId:entityId(row.archive_id),archiveOrdinal:integer(row.archive_ordinal)}
  if(row.status==='moved'&&itemId!==null){
    const destinationListId=entityId(row.destination_list_id),destinationItemId=entityId(row.destination_item_id)
    if(destinationListId===listId||destinationItemId===itemId)throw error()
    return {...proof,itemId,status:'moved',destinationListId,destinationItemId}
  }
  if(row.status==='merged'&&itemId===null){
    const targetListId=entityId(row.target_list_id)
    if(targetListId===listId)throw error()
    return {...proof,itemId:null,status:'merged',targetListId}
  }
  throw error()
}
export async function inspectRemovalEvidence(client:Pick<SupabaseClient,'rpc'>,ownerId:string,
  origin:Pick<ListOrigin,'ownerId'|'marker'|'listId'>,
  itemId:string|null,isActive:()=>boolean):Promise<RemovalEvidence>{
  if(!isActive()||origin.ownerId!==ownerId)throw error()
  entityId(ownerId);entityId(origin.marker);entityId(origin.listId)
  if(itemId!==null)entityId(itemId)
  const {data,error:rpcError}=await client.rpc('inspect_e4_removal_v2',{p_marker:origin.marker,p_list:origin.listId,p_item:itemId})
  if(!isActive())throw error()
  if(rpcError)throw rpcError
  return parseRemovalEvidence(data,origin.listId,itemId)
}
