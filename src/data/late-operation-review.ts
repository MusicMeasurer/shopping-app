import type { SupabaseClient } from '@supabase/supabase-js'
import { inspectRemovalEvidence, type RemovalEvidence } from './list-intent-origin'
import type { Storage } from './storage'
import { readSyncEventBatch } from './sync-event-feed'

type ReviewStorage=Pick<Storage,'readLateItemReviews'|'readLocalListChanges'|'readAccountListOrigin'>

export function createLateOperationReview(storage:ReviewStorage,client:Pick<SupabaseClient,'rpc'>,
  accountId:string,isActive:()=>boolean){
  function assertActive(){
    if(!isActive())throw new Error('Аккаунт изменился')
  }

  async function compare<T extends {evidence:RemovalEvidence;localListId:string;subjectId?:string}>(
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
    return {original,evidence,serverPosition:batch.position,list:list(listId),
      item:subjectId?item(listId,subjectId):null,
      destination:destinationId?{list:list(destinationId),item:destinationItemId?item(destinationId,destinationItemId):null}:null}
  }

  return {
    item:(operationId:string)=>compare(async()=>{
      const row=(await storage.readLateItemReviews(accountId)).find(entry=>entry.operation.operationId===operationId)
      if(!row||row.operation.kind==='upsert'||row.operation.kind==='delete')return undefined
      const {operation,evidence}=row
      if(evidence.listId!==operation.remoteListId||
        evidence.itemId!==(operation.kind==='cloud-add'?null:operation.itemId))return undefined
      return {...row,localListId:operation.localListId,subjectId:operation.itemId}
    }),
    list:(operationId:string)=>compare(async()=>{
      const change=(await storage.readLocalListChanges(accountId)).find(row=>row.operationId===operationId)
      return change?.lateReview?{change,evidence:change.lateReview,localListId:change.localListId}:undefined
    }),
  }
}
