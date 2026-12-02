import { canAcceptFencedSnapshot, compareListIntent, provenListRemoval } from './list-intent-recovery'
import type { SupabaseClient } from '@supabase/supabase-js'
import { TerminalFeedEvidenceMissing,type Storage,type ListIntentQueueKey } from './storage'
import { readSyncEventBatch } from './sync-event-feed'
import { fetchReceiptArchives } from './cloud-archive'
import { createListIntentTransport,inspectRemovalEvidence,type ListIntentDecision,type ListIntentQueueState,type ListIntentReceipt } from './list-intent-origin'

type QueueStorage=Pick<Storage,'readAccountCompletionRequests'|'readQueuedListMerges'|'transitionListIntent'|'readTerminalFeedBoundary'|'applyAccountFeed'|'readUnsentListIntentReview'|'discardUnsentListIntentReview'|'readLegacyListIntentReview'>
type Result=Awaited<ReturnType<Storage['transitionListIntent']>>
type Action='apply'|'cancel'|'resolve'

type ClaimedReview = Readonly<{
  generation:number
  local:ListIntentQueueState['saved']
  fence:ListIntentQueueState['fence']
  comparison:ReturnType<typeof compareListIntent>
  origins:readonly Awaited<ReturnType<typeof inspectRemovalEvidence>>[]
}>

/** One shared coordinator for v2 completions and merges. It operates on
 * existing durable rows, never creates a replacement origin or queue.
 * A done receipt is NOT local domain reconciliation. The parent stays
 * durable and locked until a separate atomic reconciliation succeeds. */
export function createListIntentWorker(storage:QueueStorage,client:Pick<SupabaseClient,'rpc'|'from'>,ownerId:string,isActive:()=>boolean){
  const transport=createListIntentTransport(client,ownerId,isActive)
  function assertActive(key:ListIntentQueueKey){
    if(key.accountId!==ownerId||!isActive())throw new Error('Аккаунт изменился')
  }
  async function reviewSnapshot<T extends {source:{listId:string};target?:{listId:string}}>(
    key:ListIntentQueueKey,read:(key:ListIntentQueueKey)=>Promise<T|undefined>,
  ){
    assertActive(key)
    const local=await read(key)
    assertActive(key)
    if(!local)return undefined
    const batch=await readSyncEventBatch(client,ownerId,undefined,isActive)
    assertActive(key)
    if(batch.kind!=='snapshot')throw new Error('Не удалось получить актуальный снимок для сверки')
    const scopes=new Set([local.source.listId,local.target?.listId])
    const current=await read(key)
    assertActive(key)
    if(!current||JSON.stringify(current)!==JSON.stringify(local))return undefined
    return {local,serverPosition:batch.position,server:batch.changes.filter(change=>scopes.has(change.listId))}
  }
  async function current(key:ListIntentQueueKey):Promise<ListIntentQueueState|undefined>{
    assertActive(key)
    const rows=key.kind==='completion'?await storage.readAccountCompletionRequests(ownerId):
      await storage.readQueuedListMerges(ownerId)
    assertActive(key)
    const row=rows.find(r=>r.operationId===key.operationId&&('source' in r?
      r.source.localListId===key.localListId&&r.source.remoteListId===key.remoteListId:
      r.localListId===key.localListId&&r.remoteListId===key.remoteListId))
    return row?.v2
  }
  async function execute(key:ListIntentQueueKey,state:ListIntentQueueState,action:Action,decision?:ListIntentDecision,admittedReplay?:true):Promise<Result>{
    assertActive(key)
    const staged=await storage.transitionListIntent(key,state.generation,{kind:'stage',action,decision,admittedReplay})
    assertActive(key)
    if(staged.kind!=='saved')return staged
    // Read the command persisted by the transaction, not the caller's
    // mutable decision/payload. A failed response leaves this exact command.
    const queued=staged.state,command=queued.command
    if(!command||command.action!==action)throw new Error('Команда синхронизации изменилась')
    const receipt=command.action==='resolve'&&command.decision?
      await transport.resolve(queued.saved,command.decision):
      command.action==='cancel'?await transport.cancel(queued.saved):
      await transport.apply(queued.saved)
    assertActive(key)
    const archives=await fetchReceiptArchives(client,receipt,ownerId,isActive)
    assertActive(key)
    const result=await storage.transitionListIntent(key,queued.generation,{kind:'record',receipt,source:command.action,archives})
    assertActive(key)
    return result
  }
  async function inspect(key:ListIntentQueueKey,state:ListIntentQueueState):Promise<Result>{
    assertActive(key)
    if(state.delivery==='unsent'||state.fence)return {kind:'saved',state}
    // Terminal receipts are already durable. Never turn a later GC result
    // into an unknown local state or emit a new destructive action.
    if(state.receipt?.state==='done'||state.receipt?.state==='cancelled')return {kind:'saved',state}
    const receipt=await transport.inspect(state.saved)
    assertActive(key)
    if((receipt.state==='unknown'&&state.unknown)||(!state.command&&!state.unknown&&JSON.stringify(receipt)===JSON.stringify(state.receipt)))
      return {kind:'saved',state}
    const archives=await fetchReceiptArchives(client,receipt,ownerId,isActive)
    assertActive(key)
    const result=await storage.transitionListIntent(key,state.generation,{kind:'record',receipt,source:'inspect',archives})
    assertActive(key)
    return result
  }
  async function withCurrent(key:ListIntentQueueKey,fn:(state:ListIntentQueueState)=>Promise<Result>):Promise<Result>{
    const state=await current(key)
    return state?fn(state):{kind:'stale'}
  }
  async function advance(key:ListIntentQueueKey):Promise<Result>{
    return withCurrent(key,state=>state.delivery==='unsent'?execute(key,state,'apply'):inspect(key,state))
  }
  async function recover(key:ListIntentQueueKey):Promise<Result>{
    const observed=await advance(key)
    if(observed.kind!=='saved')return observed
    const state=observed.state,command=state.command
    if(!command||state.fence)return observed
    if(!state.unknown){
      // A current receipt still allows a previously persisted decision or
      // cancellation to finish. The RPC validates the exact revision and
      // returns any already recorded result under the original nonce.
      return execute(key,state,command.action,command.decision)
    }
    if(command.action==='resolve'||state.receipt)return observed
    const {source,target}=state.saved.payload as {
      source:{list_id:string;marker:string};target?:{list_id:string;marker:string}
    }
    // A missing receipt is not a no-effect proof. Check the original
    // retained scopes using server time before attempting the same command.
    // The mutating RPC revalidates the scopes, fence and expected snapshot.
    for(const scope of [source,...(target?[target]:[])]){
      const evidence=await inspectRemovalEvidence(client,ownerId,
        {ownerId,listId:scope.list_id,marker:scope.marker},null,isActive)
      if(evidence.status!=='active'||evidence.expired)return observed
    }
    return execute(key,state,command.action,command.decision,true)
  }
  async function reconcile(key:ListIntentQueueKey):Promise<boolean>{
    const state=await current(key)
    if(!state||state.receipt?.state!=='done')return false
    const boundary=await storage.readTerminalFeedBoundary(ownerId),expected=boundary.position
    assertActive(key)
    const apply=async(cursor:string|undefined)=>{
      // Read after the durable terminal receipt. Both the cursor and the
      // exact queue generation are compared in the commit transaction.
      const batch=await readSyncEventBatch(client,ownerId,cursor,isActive)
      assertActive(key)
      if(batch.kind==='unsupported')throw new Error('Не удалось подтвердить актуальное состояние списков')
      const next=batch.kind==='snapshot'?batch.position:batch.through
      const changes=batch.kind==='snapshot'?batch.changes:batch.events.map(event=>event.change)
      const committed=await storage.applyAccountFeed(ownerId,expected,next,changes,batch.kind==='snapshot',isActive,batch,
        {key,generation:state.generation,snapshotFence:boundary.snapshotFence})
      assertActive(key)
      return committed
    }
    try{return await apply(expected)}
    catch(error){
      if(!(error instanceof TerminalFeedEvidenceMissing)||expected===undefined)throw error
      // Only missing evidence justifies a full snapshot; network failures,
      // account changes and contradictory data are not hidden by fallback.
      return apply(undefined)
    }
  }
  return {
    reconcile,
    /** Automatically adopt newly discovered evidence using the original
     * claimed key only. Bind to the exact reviewed receipt and generation.
     * Never substitute different evidence or send apply/resolve. */
    async acceptReviewedReceipt(key:ListIntentQueueKey,review:{generation:number;local:ListIntentQueueState['saved'];receipt:ListIntentReceipt}):Promise<Result>{
      const presented=structuredClone(review),state=await current(key)
      if(!state||state.delivery!=='claimed'||state.fence||state.generation!==presented.generation||
        JSON.stringify(state.saved)!==JSON.stringify(presented.local)||presented.receipt.state==='unknown')
        throw new Error('Операция изменилась. Повторите сверку.')
      const receipt=await transport.inspect(state.saved)
      assertActive(key)
      if(receipt.state==='unknown'||JSON.stringify(receipt)!==JSON.stringify(presented.receipt))
        throw new Error('Квитанция изменилась. Повторите сверку.')
      const archives=await fetchReceiptArchives(client,receipt,ownerId,isActive)
      assertActive(key)
      const result=await storage.transitionListIntent(key,state.generation,{kind:'record',receipt,source:'inspect',archives})
      assertActive(key)
      if(result.kind==='stale')throw new Error('Операция изменилась. Повторите сверку.')
      return result
    },
    /** A claimed intention can be compared but cannot be discarded on
     * the strength of an absent receipt or an expired/missing marker.
     * The observations are sequential reads, not one server transaction. */
    reviewClaimed:async(key:ListIntentQueueKey)=>{
      const state=await current(key)
      if(!state||state.delivery!=='claimed'||state.receipt?.state==='done'||state.receipt?.state==='cancelled')return undefined
      const first=await transport.inspect(state.saved)
      assertActive(key)
      const payload=state.saved.payload,source=payload.source as {list_id:string;marker:string},
        target=payload.target as {list_id:string;marker:string}|undefined
      const scopes=[source,...(target?[target]:[])]
      const origins=await Promise.all(scopes.map(scope=>inspectRemovalEvidence(client,ownerId,
        {ownerId,listId:scope.list_id,marker:scope.marker},null,isActive)))
      const batch=await readSyncEventBatch(client,ownerId,undefined,isActive)
      assertActive(key)
      if(batch.kind!=='snapshot')throw new Error('Не удалось получить актуальный снимок для сверки')
      const last=await transport.inspect(state.saved)
      assertActive(key)
      const latest=await current(key)
      if(!latest||latest.generation!==state.generation||JSON.stringify(latest)!==JSON.stringify(state)||
        JSON.stringify(first)!==JSON.stringify(last))return undefined
      const ids=new Set(scopes.map(scope=>scope.list_id))
      const server=batch.changes.filter(change=>ids.has(change.listId))
      const comparison=compareListIntent(state.saved,server)
      return {local:state.saved,generation:state.generation,receipt:last,previousReceipt:state.receipt,origins,
        serverPosition:batch.position,server,comparison,fence:state.fence,
        activeListNames:batch.changes.flatMap(change=>change.entity==='list'&&change.metadata?[change.metadata.name]:[]),
        canAcceptCurrent:canAcceptFencedSnapshot(state,comparison,origins),canDiscard:false as const}
    },
    // Explicitly stop further execution of this immutable key. A lost
    // response can be retried with the same tuple after restart.
    fenceClaimed:(key:ListIntentQueueKey,generation:number)=>withCurrent(key,async state=>{
      if(state.delivery!=='claimed'||state.generation!==generation)return {kind:'stale'}
      if(state.fence||state.receipt?.state==='done'||state.receipt?.state==='cancelled')return {kind:'saved',state}
      const {receipt,fence}=await transport.fence(state.saved)
      assertActive(key)
      const archives=await fetchReceiptArchives(client,receipt,ownerId,isActive)
      assertActive(key)
      const result=await storage.transitionListIntent(key,state.generation,fence?
        {kind:'fence',receipt,proof:fence,archives}:{kind:'record',receipt,source:'inspect',archives})
      assertActive(key)
      return result
    }),
    // The explicit choice releases a parent and applies the reviewed current
    // cloud state in one transaction. A later operation must still go through
    // normal user initiation, fresh origin capture and its own nonce.
    async confirmClaimedReview(key:ListIntentQueueKey,review:ClaimedReview,choice:'accept-current'):Promise<boolean>{
      if(choice!=='accept-current')return false
      const presented=structuredClone(review),state=await current(key)
      if(!state?.fence||!presented.fence||state.generation!==presented.generation||
        JSON.stringify(state.saved)!==JSON.stringify(presented.local)||
        JSON.stringify(state.fence)!==JSON.stringify(presented.fence))return false
      const boundary=await storage.readTerminalFeedBoundary(ownerId)
      assertActive(key)
      const batch=await readSyncEventBatch(client,ownerId,undefined,isActive)
      assertActive(key)
      if(batch.kind!=='snapshot')throw new Error('Не удалось получить актуальный снимок для сверки')
      const comparison=compareListIntent(state.saved,batch.changes)
      if(JSON.stringify(comparison)!==JSON.stringify(presented.comparison))return false
      const payload=state.saved.payload
      const scopes=[payload.source,...(payload.target?[payload.target]:[])] as {list_id:string;marker:string}[]
      const missing=new Set(comparison.filter(scope=>!scope.current).map(scope=>scope.listId))
      const removals=await Promise.all(scopes.filter(scope=>missing.has(scope.list_id)).map(scope=>
        inspectRemovalEvidence(client,ownerId,{ownerId,marker:scope.marker,listId:scope.list_id},null,isActive)))
      assertActive(key)
      if(!canAcceptFencedSnapshot(state,comparison,removals)||removals.some(proof=>
        JSON.stringify(proof)!==JSON.stringify(provenListRemoval(presented.origins,proof.listId))))return false
      const committed=await storage.applyAccountFeed(ownerId,boundary.position,batch.position,batch.changes,true,isActive,batch,
        {key,generation:state.generation,snapshotFence:boundary.snapshotFence,executionFence:state.fence,removals})
      assertActive(key)
      return committed
    },
    /** Explicit comparison only; never persists a refreshed origin or sends
     * a destructive RPC. A caller must present this evidence to the user. */
    reviewUnsent:(key:ListIntentQueueKey)=>reviewSnapshot(key,k=>storage.readUnsentListIntentReview(k)),
    reviewLegacy:(key:ListIntentQueueKey)=>reviewSnapshot(key,k=>storage.readLegacyListIntentReview(k)),
    discardReviewedUnsent:async(key:ListIntentQueueKey,generation:number)=>{
      assertActive(key)
      const discarded=await storage.discardUnsentListIntentReview(key,generation)
      assertActive(key)
      return discarded
    },
    /** First delivery is allowed only for a durable unsent intention.
     * Subsequent automatic processing inspects rather than replays. */
    advance,
    recover,
    recheck:(key:ListIntentQueueKey)=>withCurrent(key,async state=>{
      if(state.delivery!=='claimed'||state.fence||state.command||state.unknown)return {kind:'saved',state}
      const conflict=state.receipt?.conflicts[0]
      if(!conflict)return {kind:'saved',state}
      const receipt=await transport.recheck(state.saved,{id:String(conflict.conflict_id),revision:Number(conflict.revision)})
      assertActive(key)
      if(JSON.stringify(receipt)===JSON.stringify(state.receipt))return {kind:'saved',state}
      const archives=await fetchReceiptArchives(client,receipt,ownerId,isActive)
      assertActive(key)
      const result=await storage.transitionListIntent(key,state.generation,{kind:'record',receipt,source:'inspect',archives})
      assertActive(key)
      return result
    }),
    inspect:(key:ListIntentQueueKey)=>withCurrent(key,state=>inspect(key,state)),
    /** Explicit retry sends the same durable command; unknown is not a
     * request to refresh the origin or create a replacement ID. */
    retry:(key:ListIntentQueueKey)=>withCurrent(key,state=>state.command?
      execute(key,state,state.command.action,state.command.decision):inspect(key,state)),
    cancel:(key:ListIntentQueueKey)=>withCurrent(key,async state=>{
      if(state.delivery!=='unsent')return execute(key,state,'cancel')
      assertActive(key)
      const result=await storage.transitionListIntent(key,state.generation,{kind:'cancel-unsent'})
      assertActive(key)
      return result
    }),
    resolve:(key:ListIntentQueueKey,decision:ListIntentDecision)=>withCurrent(key,state=>execute(key,state,'resolve',decision)),
  }
}
