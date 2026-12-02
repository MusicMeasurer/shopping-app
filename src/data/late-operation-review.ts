import type { SupabaseClient } from '@supabase/supabase-js'
import { inspectRemovalEvidence, type RemovalEvidence } from './list-intent-origin'
import type { Storage } from './storage'
import { itemNameKey } from '../domain/item-names'
import { readSyncEventBatch } from './sync-event-feed'

type ReviewStorage=Pick<Storage,'readLateItemReviews'|'readLocalListChanges'|'readAccountListOrigin'>

export function createLateOperationReview(storage:ReviewStorage,client:Pick<SupabaseClient,'rpc'>,
  accountId:string,isActive:()=>boolean){
  function assertActive(){
    if(!isActive())throw new Error('Аккаунт изменился')
  }

  async function compare<T extends {evidence:RemovalEvidence;localListId:string;subjectId?:string;recoveryName?:string}>(
    read:()=>Promise<T|undefined>,
  ){
    assertActive()
    const original=await read()
    assertActive()
    if(!original)return undefined
    const {listId,itemId}=original.evidence
    const origin=await storage.readAccountListOrigin(accountId,original.localListId)
    assertActive()
    const evidence:RemovalEvidence=origin?.listId===listId?
      await inspectRemovalEvidence(client,accountId,origin,itemId,isActive):
      {status:'unknown',listId,itemId,expired:null}
    const batch=await readSyncEventBatch(client,accountId,undefined,isActive)
    assertActive()
    if(batch.kind!=='snapshot')throw new Error('Не удалось получить актуальный снимок для сверки')
    const current=await read()
    assertActive()
    if(JSON.stringify(current)!==JSON.stringify(original))return undefined
    const list=(id:string)=>{
      const row=batch.changes.find(change=>change.entity==='list'&&change.listId===id)
      return row?.entity==='list'?row.metadata:null
    }
    const item=(listId:string,id:string)=>{
      const row=batch.changes.find(change=>change.entity==='item'&&change.listId===listId&&change.itemId===id)
      return row?.entity==='item'?row.item:null
    }
    const destinationId=evidence.status==='moved'?evidence.destinationListId:evidence.status==='merged'?evidence.targetListId:null
    const destinationItemId=evidence.status==='moved'?evidence.destinationItemId:null
    const subjectId=itemId??original.subjectId
    const recoveryMatches=batch.changes.flatMap(change=>change.entity==='item'&&change.item&&
      change.listId===(destinationId??listId)&&change.itemId!==subjectId&&original.recoveryName!==undefined&&
      itemNameKey(change.item.name)===itemNameKey(original.recoveryName)?[change.item]:[])
      .sort((a,b)=>a.id.localeCompare(b.id))
    return {original,evidence,serverPosition:batch.position,list:list(listId),
      item:subjectId?item(listId,subjectId):null,recoveryMatches,
      destination:destinationId?{list:list(destinationId),item:destinationItemId?item(destinationId,destinationItemId):null}:null}
  }

  return {
    item:(operationId:string)=>compare(async()=>{
      const row=(await storage.readLateItemReviews(accountId)).find(entry=>entry.operation.operationId===operationId)
      if(!row||row.operation.kind==='upsert'||row.operation.kind==='delete')return undefined
      const {operation,evidence}=row
      if(evidence.listId!==operation.remoteListId||
        evidence.itemId!==(operation.kind==='cloud-add'?null:operation.itemId))return undefined
      return {...row,localListId:operation.localListId,subjectId:operation.itemId,
        recoveryName:operation.kind==='cloud-delete'?undefined:(row.following??operation.item).name}
    }),
    list:(operationId:string)=>compare(async()=>{
      const change=(await storage.readLocalListChanges(accountId)).find(row=>row.operationId===operationId)
      return change?.lateReview?{change,evidence:change.lateReview,localListId:change.localListId}:undefined
    }),
  }
}

type Reader=ReturnType<typeof createLateOperationReview>
export type LateReviewView=
  | {kind:'item';review:NonNullable<Awaited<ReturnType<Reader['item']>>>}
  | {kind:'list';review:NonNullable<Awaited<ReturnType<Reader['list']>>>}
export type LateOperationActions={
  run(kind:'item'|'list',operationId:string,action:string,view?:LateReviewView):Promise<LateReviewView|undefined>
}

export function lateReviewCanAccept(view:LateReviewView):boolean{
  const {evidence,list,item}=view.review
  if(view.kind==='list'||view.review.original.operation.kind==='cloud-add')
    return !list&&(evidence.status==='deleted'||evidence.status==='merged')&&evidence.itemId===null
  return !item&&(evidence.status==='archived'||evidence.status==='deleted'||evidence.status==='moved')&&evidence.itemId!==null
}

export function lateReviewDestination(view:LateReviewView){
  if(view.kind!=='item'||view.review.original.operation.kind==='cloud-delete'||!lateReviewCanAccept(view))return null
  const {evidence,destination,list}=view.review
  return evidence.status==='moved'||evidence.status==='merged'?destination?.list??null:list
}

export function createLateOperationActions(storage:Storage,client:Pick<SupabaseClient,'rpc'>,
  accountId:string,isActive:()=>boolean,onChanged:()=>void):LateOperationActions{
  const reader=createLateOperationReview(storage,client,accountId,isActive)
  async function read(kind:'item'|'list',id:string):Promise<LateReviewView|undefined>{
    if(kind==='item'){
      const review=await reader.item(id)
      if(review)return {kind,review}
    }else{
      const review=await reader.list(id)
      if(review)return {kind,review}
    }
  }
  return {async run(kind,operationId,action,view){
    const fresh=await read(kind,operationId)
    if(action==='late-review')return fresh
    const comparable=(value:LateReviewView|undefined)=>value&&JSON.stringify({
      ...value,review:{...value.review,serverPosition:undefined},
    })
    if(!fresh||!isActive()||!lateReviewCanAccept(fresh)||comparable(view)!==comparable(fresh))
      throw new Error('Состояние изменилось. Повторите сверку.')
    if(fresh.kind==='list'&&(action==='late-accept'||action==='late-restore-list')){
      await storage.reconcileLateListReview(accountId,fresh.review.original.change,fresh.review.evidence,
        action==='late-restore-list',isActive)
    }else if(fresh.kind==='item'&&(action==='late-accept'||action==='late-copy')){
      const target=action==='late-copy'?lateReviewDestination(fresh):undefined
      if(target===null)throw new Error('Список для восстановления недоступен.')
      await storage.reconcileLateItemReview(accountId,operationId,fresh.review.original,fresh.review.evidence,target,isActive,fresh.review.recoveryMatches)
    }else throw new Error('Действие недоступно.')
    if(isActive())onChanged()
  }}
}


/** A confirmed absence can satisfy a delete; moved items and saved edits
 * keep their existing choice. Reuse the same durable reconciliation CAS. */
export async function reconsiderLateItemDelete(storage:Storage,client:Pick<SupabaseClient,'rpc'>,
  accountId:string,operationId:string,isActive:()=>boolean):Promise<boolean>{
  const review=await createLateOperationReview(storage,client,accountId,isActive).item(operationId)
  if(!review||!isActive()||review.original.operation.kind!=='cloud-delete'||review.item||
    review.evidence.expired||(review.evidence.status!=='deleted'&&review.evidence.status!=='archived'))return false
  await storage.reconcileLateItemReview(accountId,operationId,review.original,review.evidence,undefined,isActive)
  if(review.evidence.status==='archived')
    storage.listSyncLedger.notifyCancellation(accountId,'Удаление не выполнено: покупка уже сохранена в архиве.')
  return true
}
