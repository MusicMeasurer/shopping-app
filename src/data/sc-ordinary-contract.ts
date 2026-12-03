import type { Item } from '../domain/shopping'
import { id, record } from './account-feed'
import { parseCloudListMetadata, type CloudListMetadata } from './e4-cloud-list-metadata'
import { parseRemoteItems, type RemoteItem } from './remote-snapshot'

/** Candidate only. 062 is not installed on the managed lab. */
export const scOrdinaryEnabled = () => import.meta.env.VITE_SC_ORDINARY_SYNC === 'true'
export type ScKind = 'list.create' | 'list.update' | 'item.add' | 'item.update' | 'item.delete'
export type ScPatch = { name?: string; symbol?: string; purchased?: boolean; quantity?: number|null; unit?: string|null }
export interface ScCommand {
  operation_id: string
  kind: ScKind
  list_id: string
  item_id?: string
  changed_at: string
  patch: ScPatch
}
export interface ScStored {
  wire: ScCommand
  sequence: number
  claimed?: true
  rejected?: true
  error?: true
}
export interface ScWork {
  source: 'draft'|'metadata'|'item'
  localListId: string
  state: ScStored
}
export interface ScClaim extends ScWork { replay: boolean }
export class ScUpdateRequired extends Error {
  readonly code = 'SC_UPDATE_REQUIRED'
  constructor() { super('Необходимо обновить приложение. Несовместимая очередь не отправляется.'); this.name='ScUpdateRequired' }
}
export function scStored(kind: ScKind, operationId: string, listId: string, patch: ScPatch,
  stamp: number, sequence: number, itemId?: string): ScStored {
  return {sequence, wire:{operation_id:id(operationId),kind,list_id:id(listId),
    ...(itemId===undefined?{}:{item_id:id(itemId)}),changed_at:new Date(stamp).toISOString(),patch}}
}
export function itemPatch(before: Item|undefined, after: Item): ScPatch {
  const result: ScPatch={}
  if(!before||before.name!==after.name)result.name=after.name
  if(!before||before.purchased!==after.purchased)result.purchased=after.purchased
  if(!before||(before.quantity??null)!==(after.quantity??null)||(before.unit??null)!==(after.unit??null)){
    result.quantity=after.quantity??null
    result.unit=after.unit?.trim()||null
  }
  return result
}
export function applyItemPatch(item: Item, patch: ScPatch): Item {
  return {...item,...(patch.name!==undefined?{name:patch.name}:{}),
    ...(patch.purchased!==undefined?{purchased:patch.purchased}:{}),
    ...(Object.hasOwn(patch,'quantity')?{quantity:patch.quantity??undefined,unit:patch.unit??undefined}:{})}
}
/** A claimed head precedes unclaimed successors. List creation must bind
 * before its children enter a transport batch. A failed head only blocks its
 * own entity for this invocation; independent entities remain eligible. */
export function chooseScBatch(work: readonly ScWork[], blocked: ReadonlySet<string>,
  onlyListId?:string, onlyItemId?:string): ScWork[] {
  if(work.some(w=>w.state.rejected))throw new ScUpdateRequired()
  const draftLists=new Set(work.filter(w=>w.source==='draft').map(w=>w.localListId))
  const sorted=[...work].sort((a,b)=>Number(!!b.state.claimed)-Number(!!a.state.claimed)||
    a.state.sequence-b.state.sequence||a.state.wire.operation_id.localeCompare(b.state.wire.operation_id))
  const seen=new Set<string>(),selected:ScWork[]=[]
  let bytes=2
  for(const w of sorted){
    if(onlyListId&&w.localListId!==onlyListId)continue
    if(onlyItemId&&w.source==='item'&&w.state.wire.item_id!==onlyItemId)continue
    if(onlyItemId&&w.source==='metadata')continue
    if(w.source!=='draft'&&draftLists.has(w.localListId))continue
    const scope=w.source==='item'?'item:'+w.state.wire.item_id:'list:'+w.localListId
    if(seen.has(scope))continue
    seen.add(scope)
    if(blocked.has(w.state.wire.operation_id))continue
    const size=new TextEncoder().encode(JSON.stringify(w.state.wire)).length+2
    if(size>131000)throw new Error('Operation exceeds synchronization limit')
    if(selected.length===50||bytes+size>131000)break
    bytes+=size;selected.push(w)
  }
  return selected
}
export interface ScReceipt {
  operationId:string
  listId:string
  itemId?:string
  outcome:'applied'|'noop'
  reason?:string
  metadata?:CloudListMetadata
  item?:RemoteItem
  revision?:number
  terminal:boolean
}
export type ScOutcome = ScReceipt | {operationId:string;outcome:'error';code:string}
export type ScBatchResult = {status:'update_required'} | {status:'ok';results:ScOutcome[]}
const reasons=new Set(['not_newer','name_occupied','identity_exists','list_terminal','item_terminal','item_unavailable'])
/** Validate the entire reply before touching local state. A receipt is
 * historical evidence, not permission to overwrite a newer local snapshot. */
export function parseScBatch(raw:unknown, accountId:string, commands:readonly ScCommand[]):ScBatchResult{
  const envelope=record(raw)
  if(envelope.status==='update_required'&&Array.isArray(envelope.results)&&!envelope.results.length)return {status:'update_required'}
  if(envelope.status!=='ok'||!Array.isArray(envelope.results)||envelope.results.length!==commands.length)
    throw new Error('Invalid SC batch response')
  const results:ScOutcome[]=envelope.results.map((value,index)=>{
    const row=record(value),cmd=commands[index],operationId=id(row.operation_id)
    if(operationId!==cmd.operation_id)throw new Error('SC receipt identity mismatch')
    if(row.outcome==='error'){
      if(typeof row.code!=='string'||!/^[0-9A-Z]{5}$/.test(row.code))throw new Error('Invalid SC error')
      return {operationId,outcome:'error',code:row.code}
    }
    if(row.outcome!=='applied'&&row.outcome!=='noop')throw new Error('Invalid SC receipt outcome')
    const listId=id(row.list_id)
    if(cmd.kind!=='list.create'&&listId!==cmd.list_id)throw new Error('SC list identity mismatch')
    const reason=row.reason==null?undefined:row.reason
    if(reason!==undefined&&(typeof reason!=='string'||!reasons.has(reason)))throw new Error('Invalid SC receipt reason')
    const snapshot=row.snapshot===null?null:record(row.snapshot)
    const list=cmd.kind.startsWith('list.')
    const itemId=list?undefined:id(row.item_id)
    if(!list&&cmd.kind!=='item.add'&&itemId!==cmd.item_id)throw new Error('SC item identity mismatch')
    const terminal=reason==='list_terminal'||reason==='item_terminal'||reason==='item_unavailable'||snapshot?.deleted_at!=null
    if(!snapshot&&(!terminal||row.outcome!=='noop'))throw new Error('Missing SC receipt snapshot')
    let metadata:CloudListMetadata|undefined,item:RemoteItem|undefined,revision:number|undefined
    if(snapshot){
      if(snapshot.id!==(list?listId:itemId)||
        (list?snapshot.owner_id!==accountId:snapshot.list_id!==listId))throw new Error('Foreign SC snapshot')
      const v=list?snapshot.revision:snapshot.version
      if(!Number.isSafeInteger(v)||(v as number)<0)throw new Error('Invalid SC snapshot revision')
      revision=v as number
      if(!terminal){
        if(list)metadata=parseCloudListMetadata([snapshot],accountId)[0]
        else item=parseRemoteItems([snapshot],listId)[0]
      }
    }
    if(row.outcome==='applied'&&terminal&&cmd.kind!=='item.delete')throw new Error('Invalid terminal SC effect')
    return {operationId,listId,itemId,outcome:row.outcome,reason,metadata,item,revision,terminal}
  })
  return {status:'ok',results}
}
