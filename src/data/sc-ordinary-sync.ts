import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchReceiptArchives, verifyReceiptArchives } from './cloud-archive'
import type { Storage } from './storage'
import { serializeAccountItemFlush } from './account-sync'
import { parseAccountFeedSnapshot, type AccountFeedChange } from './account-feed'
import { parseScBatch, ScUpdateRequired, type ScClaim, type ScReceipt } from './sc-ordinary-contract'

/** Empty automatic Push is a local no-op. Explicit scoped retry keeps its
 * existing admission checks. Recheck scope after every asynchronous boundary;
 * the caller's coalesced follow-up handles work queued during the read. */
export async function admitScPush(storage:Pick<Storage,'hasAccountSyncWork'>,accountId:string,
  isActive:()=>boolean,verify:()=>Promise<string|null>,scoped=false):Promise<boolean>{
  if(!isActive())return false
  if(!scoped&&!await storage.hasAccountSyncWork(accountId))return false
  if(!isActive())return false
  const verified=await verify()
  if(!isActive())return false
  if(verified!==accountId)throw new Error('Account changed')
  return true
}

/** One ordinary sender for list creation, metadata and purchases. The
 * IndexedDB claim freezes the exact command before transport. No legacy
 * reconciliation or cancellation RPC is used in this mode. */
export function flushScOrdinary(storage:Storage,client:Pick<SupabaseClient,'rpc'>&Partial<Pick<SupabaseClient,'from'>>,accountId:string,
  isActive:()=>boolean,onReconciled:()=>void=()=>{},onlyListId?:string,onlyItemId?:string){
  return serializeAccountItemFlush(storage,accountId,async()=>{
    const failed=new Set<string>()
    let failure:unknown
    const ledger=storage.listSyncLedger
    while(isActive()){
      const claims=await storage.claimScBatch(accountId,failed,onlyListId,onlyItemId,isActive)
      if(!isActive()||!claims.length)break
      for(const claim of claims)ledger.begin(accountId,claim.state.wire.operation_id,[claim.localListId],
        claim.source==='item'?'items':'lists',true,undefined,claim.state.wire.item_id?[claim.state.wire.item_id]:[])
      const pending=new Map(claims.map(c=>[c.state.wire.operation_id,c]))
      try{
        const {data,error}=await client.rpc('push_e4_account_changes_v3',{p_account:accountId,p_protocol:3,
          p_operations:claims.map(c=>c.state.wire)})
        if(!isActive())return
        if(error)throw error
        const batch=parseScBatch(data,accountId,claims.map(c=>c.state.wire))
        if(batch.status==='update_required'){
          await storage.failScClaims(accountId,claims,true,isActive)
          throw new ScUpdateRequired()
        }
        // A replay or a canonical-ID adoption may refer to a row changed
        // since its frozen receipt. Read the current account snapshot only
        // in that exceptional case; no full snapshot per normal batch.
        const requiresLive=(claim:ScClaim,result:ScReceipt)=>claim.replay||
          !!result.composition||result.listId!==claim.state.wire.list_id||result.itemId!==claim.state.wire.item_id
        let live:AccountFeedChange[]|undefined
        if(batch.results.some((r,i)=>r.outcome!=='error'&&requiresLive(claims[i],r))){
          const response=await client.rpc('snapshot_e4_account_changes',{p_account:accountId})
          if(!isActive())return
          if(response.error)throw response.error
          live=parseAccountFeedSnapshot(response.data,accountId).changes
        }
        for(const [i,result] of batch.results.entries()){
          if(!isActive())return
          const claim=claims[i]
          if(result.outcome==='error'){
            await storage.failScClaims(accountId,[claim],false,isActive)
            failed.add(result.operationId);failure??=Object.assign(new Error('SC operation failed'),{code:result.code})
          }else{
            let archive
            if(result.composition){
              const expected=result.composition.archive
              if(expected.objects?.length){
                if(!client.from)throw new Error('Archive proof transport unavailable')
                const proof=await fetchReceiptArchives({from:client.from.bind(client)},expected,accountId,isActive)
                archive=verifyReceiptArchives(expected,accountId,proof)
              }else archive=[]
            }
            if(await storage.commitScReceipt(accountId,claim,result,requiresLive(claim,result)?live:undefined,isActive,archive))onReconciled()
          }
          pending.delete(result.operationId)
        }
      }catch(error){
        if(isActive()&&!(error instanceof ScUpdateRequired))await storage.failScClaims(accountId,[...pending.values()],false,isActive)
        throw error
      }finally{
        if(!isActive())for(const id of pending.keys())ledger.cancel(accountId,id)
      }
    }
    if(failure)throw failure
  })
}
