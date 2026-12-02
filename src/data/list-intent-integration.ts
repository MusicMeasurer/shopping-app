import type { SupabaseClient } from '@supabase/supabase-js'
import { createListIntentWorker } from './list-intent-worker'
import { ListIntentPreparationBlocked, type ListIntentQueueKey, type Storage } from './storage'
import type { SyncWork } from './list-sync-ledger'
import { workspaceSemanticFeedEnabled } from './sync-event-runtime'
import { cloudListEquivalenceEnabled } from './e4-list-equivalence'
import { makeListRestoreDetails, type ListRestoreAction } from './list-intent-origin'

export const listIntentCandidateEnabled = workspaceSemanticFeedEnabled && import.meta.env.VITE_LIST_INTENTS_V2 === 'true'

// Enable only on a server with the approved 061 RPC installed.
export const listIntentRecheckEnabled = listIntentCandidateEnabled && import.meta.env.VITE_LIST_INTENT_RECHECK_V2 === 'true'

type Worker=ReturnType<typeof createListIntentWorker>
export type ListIntentReviewView=
  | {kind:'claimed';review:NonNullable<Awaited<ReturnType<Worker['reviewClaimed']>>>}
  | {kind:'unsent';review:NonNullable<Awaited<ReturnType<Worker['reviewUnsent']>>>}
export type LegacyListIntentReviewView=NonNullable<Awaited<ReturnType<Worker['reviewLegacy']>>>
export type ListIntentActions = {
  reviewLegacy?: Worker['reviewLegacy']
  run(work:NonNullable<SyncWork['listIntent']>,listIds:readonly string[],action:string,view?:ListIntentReviewView,input?:string):Promise<ListIntentReviewView|undefined>
}
export function createListIntentIntegration(storage:Storage,client:Pick<SupabaseClient,'rpc'|'from'>,accountId:string,isActive:()=>boolean,
  onChanged:(domainChanged:boolean,released:boolean,archiveChanged:boolean)=>void){
  const worker=createListIntentWorker(storage,client,accountId,isActive)
  const ledger=storage.listSyncLedger
  async function process(key:ListIntentQueueKey,listIds:readonly string[],run:()=>ReturnType<Worker['advance']>=()=>worker.recover(key)){
    if(!isActive()||key.accountId!==accountId)throw new Error('Аккаунт изменился')
    ledger.begin(accountId,key.operationId,listIds,'lists')
    let domainChanged=false
    let released=false
    let archiveChanged=false
    try {
      const result=await run()
      domainChanged=result.kind==='saved'&&!!result.state.receipt?.objects.some(row=>row.outcome==='archived'||row.outcome==='deleted')
      archiveChanged=result.kind==='saved'&&!!result.state.receipt?.objects.some(row=>row.outcome==='archived')
      if(result.kind==='saved'&&result.state.receipt?.state==='done'){
        if(!await worker.reconcile(key))throw new Error('Состояние списка изменилось. Повторите сверку.')
        domainChanged=true
        released=true
        ledger.confirm(accountId,key.operationId,listIds,Date.now(),'lists')
      }else if(result.kind==='cancelled'){
        released=true
        ledger.discard(accountId,key.operationId,[])
      }
      else ledger.cancel(accountId,key.operationId)
      return result
    }catch(error){
      if(isActive()&&!(error instanceof ListIntentPreparationBlocked))ledger.fail(accountId,key.operationId)
      else ledger.cancel(accountId,key.operationId)
      throw error
    }finally{if(isActive()){ledger.changed();onChanged(domainChanged,released,archiveChanged)}}
  }
  const actions:ListIntentActions={
    reviewLegacy:worker.reviewLegacy,
    async run(work,listIds,action,view,input){
      if(!isActive()||work.key.accountId!==accountId)throw new Error('Аккаунт изменился')
      const {key}=work
      const review=async ():Promise<ListIntentReviewView|undefined>=>{
        if(work.status==='review'||work.status==='unsent'){
          const result=await worker.reviewUnsent(key)
          return result?{kind:'unsent',review:result}:undefined
        }
        const result=await worker.reviewClaimed(key)
        if(!result)return undefined
        // Confirmed server outcomes are facts, not a new user decision.
        // Automatically record the exact rechecked evidence during the
        // existing review, preserving the original operation and barrier.
        if(!result.fence&&result.receipt.state!=='unknown'&&
          (work.status==='unknown'||JSON.stringify(result.receipt)!==JSON.stringify(result.previousReceipt))){
          const adopted=await process(key,listIds,()=>worker.acceptReviewedReceipt(key,result))
          if(adopted.kind!=='saved'||adopted.state.receipt?.state==='done')return undefined
          return {kind:'claimed',review:{...result,generation:adopted.state.generation,
            previousReceipt:adopted.state.receipt}}
        }
        return {kind:'claimed',review:result}
      }
      if(action==='intent-review')return review()
      if(action==='intent-retry'){
        await process(key,listIds,work.status==='unsent'?undefined:()=>worker.retry(key));return
      }
      if(action==='intent-cancel'&&view?.kind==='claimed'){
        const receipt=view.review.receipt
        if(view.review.fence||receipt.state==='unknown'||receipt.state==='done'||receipt.state==='cancelled'||receipt.effects!==0)
          throw new Error('Отмена недоступна.')
        await process(key,listIds,()=>worker.cancel(key))
        return
      }
      if(action.startsWith('intent-restore:')&&view?.kind==='claimed'){
        if(!cloudListEquivalenceEnabled())throw new Error('Восстановление недоступно.')
        const [,conflictId,revisionText,restoreAction]=action.split(':')
        const receipt=view.review.receipt
        const conflict=receipt.state==='unknown'?undefined:receipt.conflicts.find(row=>row.conflict_id===conflictId&&String(row.revision)===revisionText)
        if(!conflict||view.review.fence)throw new Error('Конфликт изменился. Повторите сверку.')
        const details=makeListRestoreDetails(view.review.local,conflict,restoreAction as ListRestoreAction,input)
        const result=await process(key,listIds,()=>worker.resolve(key,{conflictId,revision:Number(conflict.revision),
          nonce:crypto.randomUUID(),choice:'restore_list',details}))
        return result.kind==='saved'&&result.state.receipt?.state!=='done'?review():undefined
      }
      if(action.startsWith('intent-choice:')&&view?.kind==='claimed'){
        const [,conflictId,choice]=action.split(':')
        const receipt=view.review.receipt
        const conflict=receipt.state==='unknown'?undefined:receipt.conflicts.find(row=>row.conflict_id===conflictId)
        if(!conflict||!(conflict.choices as string[]).includes(choice))throw new Error('Решение недоступно.')
        await process(key,listIds,()=>worker.resolve(key,{conflictId,revision:Number(conflict.revision),
          nonce:crypto.randomUUID(),choice,details:{}}))
        return
      }
      if(action==='intent-fence'&&view?.kind==='claimed'){
        const result=await worker.fenceClaimed(key,view.review.generation)
        if(result.kind==='stale')throw new Error('Операция изменилась. Повторите сверку.')
        if(result.kind==='cancelled'){
          ledger.discard(accountId,key.operationId,[])
          if(isActive())onChanged(false,true,false)
          return
        }
        if(result.state.receipt?.state==='done'){await process(key,listIds);return}
        ledger.changed()
        if(isActive())onChanged(!!result.state.receipt?.effects,false,
          !!result.state.receipt?.objects.some(row=>row.outcome==='archived'))
        return review()
      }
      if(action==='intent-accept'&&view?.kind==='claimed'&&view.review.canAcceptCurrent){
        if(!await worker.confirmClaimedReview(key,view.review,'accept-current'))throw new Error('Состояние изменилось. Повторите сверку.')
        ledger.discard(accountId,key.operationId,[])
      }else if(action==='intent-discard'&&view?.kind==='unsent'){
        if(!await worker.discardReviewedUnsent(key,view.review.local.generation))throw new Error('Операция уже изменилась.')
        ledger.discard(accountId,key.operationId,[])
      }else throw new Error('Действие недоступно.')
      if(isActive())onChanged(action==='intent-accept',true,false)
    },
  }
  return {process,recheck:(key:ListIntentQueueKey,ids:readonly string[])=>process(key,ids,()=>worker.recheck(key)),actions}
}
