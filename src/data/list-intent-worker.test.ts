import 'fake-indexeddb/auto'
import { expect,it,vi } from 'vitest'
import { createStorage } from './storage'
import { createItem } from '../domain/shopping'
import { makeSavedListIntent,type ListOrigin } from './list-intent-origin'
import { createListIntentWorker } from './list-intent-worker'
import { projectSyncWork, listIntentItemIndicators, completionItemIntents } from '../sync-workspace-model'

async function fixture(mode:'all_purchased'|'none_purchased'='all_purchased'){
  const name='v2-worker-'+crypto.randomUUID(),accountId=crypto.randomUUID(),localListId='groceries',
    remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const db=createStorage(name),item={...createItem(localListId,'Milk'),purchased:true}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:2}])
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:2,items:[{id:item.id,version:1,name:item.name,purchased:true,
      quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}]}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  const saved=await makeSavedListIntent(origin,operationId,mode)
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,false,saved)
  const envelope=(state:'cancelled'|'done'|'partial',effects:number)=>({operation_id:saved.identity.operationId,state,effects,
    terminal_at:state==='partial'?null:new Date().toISOString(),objects:[],lists:[],conflicts:[],decisions:[]})
  return {db,name,item,key,saved,envelope,request}
}
it('recovers a lost reply across restart and cancels using the original server fence',async()=>{
  const {db,name,item,key,saved,envelope}=await fixture()
  const rpc=vi.fn().mockImplementationOnce(async()=>{
    // The local claim must be durable before the first network send.
    expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.command).toEqual({action:'apply'})
    throw new Error('lost response')
  })
  let worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost response')
  await db.close()
  const again=createStorage(name)
  rpc.mockResolvedValueOnce({data:{operation_id:saved.identity.operationId,state:'unknown'},error:null})
  rpc.mockResolvedValueOnce({data:envelope('cancelled',0),error:null})
  worker=createListIntentWorker(again,{rpc} as never,key.accountId,()=>true)
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{unknown:true,command:{action:'apply'}}})
  expect(await worker.cancel(key)).toEqual({kind:'cancelled'})
  const args={p_marker:saved.identity.marker,p_operation:saved.identity.operationId}
  expect(rpc.mock.calls).toEqual([
    ['apply_e4_list_intent_v2',{...args,p_payload:saved.payload}],
    ['inspect_e4_list_receipt_v2',{...args,p_nonce:saved.identity.nonce}],
    ['cancel_e4_list_intent_v2',{...args,p_payload:saved.payload}],
  ])
  expect(await again.readAccountItems(key.accountId)).toEqual([item])
  expect(await again.readAccountCompletionRequests(key.accountId)).toEqual([])
  await again.close()
})
it('keeps done receipt durable, avoids stale account replies and never claims cancellation of partial results',async()=>{
  const {db,name,key,saved,envelope}=await fixture()
  let active=true
  const rpc=vi.fn().mockImplementationOnce(async()=>{
    active=false
    return {data:envelope('partial',1),error:null}
  })
  let worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>active)
  await expect(worker.advance(key)).rejects.toThrow('Аккаунт изменился')
  expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.receipt).toBeUndefined()
  await db.close()
  const again=createStorage(name)
  active=true
  rpc.mockResolvedValueOnce({data:envelope('partial',1),error:null})
  worker=createListIntentWorker(again,{rpc} as never,key.accountId,()=>active)
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'partial'},command:undefined}})
  await expect(worker.cancel(key)).rejects.toThrow()
  rpc.mockResolvedValueOnce({data:envelope('done',1),error:null})
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  expect(rpc).toHaveBeenCalledTimes(3)
  expect(await again.hasAccountSyncWork(key.accountId)).toBe(true)
  expect((await again.readAccountCompletionRequests(key.accountId))[0].v2?.saved).toEqual(saved)
  await again.close()
})
it('cancels unsent locally without any network request',async()=>{
  const {db,key,item}=await fixture()
  const rpc=vi.fn()
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  expect(await worker.cancel(key)).toEqual({kind:'cancelled'})
  expect(await worker.advance(key)).toEqual({kind:'stale'})
  expect(rpc).not.toHaveBeenCalled()
  expect(await db.readAccountItems(key.accountId)).toEqual([item])
  await db.close()
})

it('reconciles terminal completion through a fresh bounded feed, atomically releasing the original lock',async()=>{
  const {db,name,key,saved,item,envelope}=await fixture('none_purchased')
  const list=key.remoteListId,account=key.accountId
  // Establish a real durable feed cursor; an empty legacy delta is a no-op.
  await db.applyAccountFeed(account,undefined,'10',[
    {entity:'list',listId:list,metadata:{id:list,ownerId:account,name:'Groceries',kind:'permanent',position:0,revision:2}},
    {entity:'item',listId:list,itemId:item.id,item:{...item,listId:list,version:1,createdAt:new Date(item.createdAt).toISOString()}},
  ],true,()=>true,{kind:'snapshot',accountId:account,position:'10',changes:[]})
  expect(await db.readAccountFeedPosition(account)).toBe('10')
  const object={item_id:item.id,list_id:list,base_version:1,final_version:2,outcome:'deleted',provenance:'applied',
    base_snapshot:{name:item.name,version:1,purchased:true,quantity:null,unit:null},
    final_snapshot:{name:item.name,version:2,purchased:true,quantity:null,unit:null,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}
  const final={...envelope('done',1),objects:[object],lists:[{list_id:list,base_revision:2,final_revision:3,
    outcome:'preserved',provenance:'applied',target_list_id:null,final_snapshot:{available:true,deleted:false,revision:3,
      name:'Groceries',kind:'permanent',items:{}}}]}
  const rpc=vi.fn().mockResolvedValueOnce({data:final,error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  await db.close()
  const reopened=createStorage(name)
  const nextItem=crypto.randomUUID(),newName='Renamed later'
  const metadata={id:list,owner_id:account,name:newName,kind:'oneoff',position:0,revision:5}
  rpc.mockResolvedValueOnce({data:{head:'13',through:'13',events:[
    {event_position:'11',entity:'item',list_id:list,entity_id:item.id,deleted:true,snapshot:null},
    {event_position:'12',entity:'list',list_id:list,entity_id:list,deleted:false,snapshot:metadata},
    {event_position:'13',entity:'item',list_id:list,entity_id:nextItem,deleted:false,
      snapshot:{id:nextItem,list_id:list,name:'New purchase',purchased:false,quantity:null,unit:null,version:1,created_at:new Date().toISOString()}},
  ]},error:null})
  const next=createListIntentWorker(reopened,{rpc} as never,account,()=>true)
  expect(await next.reconcile(key)).toBe(true)
  expect(await reopened.readAccountCompletionRequests(account)).toEqual([])
  expect(await reopened.readAccountFeedPosition(account)).toBe('13')
  expect(await reopened.readAccountItems(account)).toMatchObject([{id:nextItem,name:'New purchase'}])
  expect(await reopened.readAccountFeedLists(account)).toMatchObject([{id:list,name:newName,kind:'oneoff',revision:5}])
  expect(await next.reconcile(key)).toBe(false)
  expect(await reopened.readAccountListOrigin(account,key.localListId)).toBeUndefined()
  await reopened.close()
})
it('refuses incomplete terminal evidence and leaves the durable parent locked on failure',async()=>{
  const {db,key,envelope}=await fixture('none_purchased')
  const rpc=vi.fn().mockResolvedValueOnce({data:envelope('done',1),error:null})
    .mockResolvedValueOnce({data:{position:'10',lists:[],items:[]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await worker.advance(key)
  await expect(worker.reconcile(key)).rejects.toThrow('итоговая квитанция')
  expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.receipt?.state).toBe('done')
  expect(await db.readAccountFeedPosition(key.accountId)).toBeUndefined()
  await db.close()
})

it('does not apply an earlier full snapshot over a newly confirmed unrelated list',async()=>{
  const {db,key,saved,item,envelope}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId,other=crypto.randomUUID()
  const object={item_id:item.id,list_id:list,base_version:1,final_version:2,outcome:'deleted',provenance:'applied',
    base_snapshot:{name:item.name,version:1,purchased:true,quantity:null,unit:null},
    final_snapshot:{name:item.name,version:2,purchased:true,quantity:null,unit:null,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}
  const final={...envelope('done',1),objects:[object],lists:[{list_id:list,base_revision:2,final_revision:3,
    outcome:'preserved',provenance:'applied',target_list_id:null,final_snapshot:{available:true,deleted:false,revision:3,
      name:'Groceries',kind:'permanent',items:{}}}]}
  const metadata={id:list,owner_id:account,name:'Groceries',kind:'permanent',position:0,revision:3}
  const unrelated={id:other,owner_id:account,name:'Independent',kind:'permanent',position:1,revision:1}
  const rpc=vi.fn().mockResolvedValueOnce({data:final,error:null}).mockImplementationOnce(async()=>{
    // This write becomes durable after the RPC's hypothetical MVCC snapshot.
    await db.bindAccountList(account,other,other)
    await db.cacheAccountListMetadata(account,[{id:other,ownerId:account,name:'Independent',kind:'permanent',position:1,revision:1}],{partial:true})
    return {data:{position:'10',lists:[metadata],items:[]},error:null}
  }).mockResolvedValueOnce({data:{position:'11',lists:[metadata,unrelated],items:[]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  await worker.advance(key)
  expect(await worker.reconcile(key)).toBe(false)
  expect((await db.readAccountCompletionRequests(account))[0].v2?.receipt?.state).toBe('done')
  expect(await db.readAccountFeedLists(account)).toEqual(expect.arrayContaining([expect.objectContaining({id:other})]))
  expect(await db.readAccountFeedPosition(account)).toBeUndefined()
  expect(await worker.reconcile(key)).toBe(true)
  expect(await db.readAccountCompletionRequests(account)).toEqual([])
  expect(await db.readAccountFeedLists(account)).toHaveLength(2)
  await db.close()
})

it('uses deferred events already received before the terminal receipt, without a second full snapshot',async()=>{
  const {db,key,item,envelope}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId
  await db.applyAccountFeed(account,undefined,'1',[],true,()=>true)
  const metadata={id:list,ownerId:account,name:'Groceries',kind:'permanent' as const,position:0,revision:3}
  const changes=[{entity:'item' as const,listId:list,itemId:item.id,item:null},
    {entity:'list' as const,listId:list,metadata}]
  await db.applyAccountFeed(account,'1','3',changes,false,()=>true)
  expect(await db.readAccountItems(account)).toEqual([item])
  const base={name:item.name,version:1,purchased:true,quantity:null,unit:null}
  const result={...envelope('done',1),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'deleted',provenance:'applied',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:3,outcome:'preserved',provenance:'applied',target_list_id:null,
      final_snapshot:{available:true,deleted:false,revision:3,name:'Groceries',kind:'permanent',items:{}}}]}
  const rpc=vi.fn().mockResolvedValueOnce({data:result,error:null})
    .mockResolvedValueOnce({data:{head:'3',through:'3',events:[]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  await worker.advance(key)
  expect(await worker.reconcile(key)).toBe(true)
  expect(rpc.mock.calls.map(([method])=>method)).toEqual(['apply_e4_list_intent_v2','pull_e4_account_changes_v2'])
  expect(await db.readAccountCompletionRequests(account)).toEqual([])
  expect(await db.readAccountItems(account)).toEqual([])
  expect(await db.readAccountFeedLists(account)).toMatchObject([{revision:3}])
  await db.close()
})
it('recovers a new list through snapshot fallback when delta lacks terminal evidence, preserving independent later items',async()=>{
  const {db,key,item,envelope}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId,newList=crypto.randomUUID(),newItem=crypto.randomUUID()
  const originalMetadata={id:list,ownerId:account,name:'Groceries',kind:'permanent' as const,position:0,revision:2}
  const originalChanges=[{entity:'list' as const,listId:list,metadata:originalMetadata},
    {entity:'item' as const,listId:list,itemId:item.id,item:{...item,listId:list,version:1,createdAt:new Date(item.createdAt).toISOString()}}]
  await db.applyAccountFeed(account,undefined,'10',originalChanges,true,()=>true)
  const base={name:item.name,version:1,purchased:true,quantity:null,unit:null}
  const result={...envelope('done',2),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'reconciled',provenance:'resolved',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:3,outcome:'reconciled',provenance:'resolved',target_list_id:null,
      final_snapshot:{available:true,deleted:true,revision:3,name:'Groceries',kind:'permanent',items:{}}}],
    decisions:[{decision_id:crypto.randomUUID(),conflict_id:crypto.randomUUID(),conflict_revision:1,
      choice:'restore_list',details:{name:'Recovered'},new_list_id:newList,new_item_id:null,
      result:{choice:'restore_list',new_list_id:newList}}]}
  const rpc=vi.fn().mockResolvedValueOnce({data:result,error:null})
    .mockResolvedValueOnce({data:{head:'10',through:'10',events:[]},error:null})
    .mockResolvedValueOnce({data:{position:'20',lists:[{id:newList,owner_id:account,name:'Recovered later',kind:'oneoff',position:1,revision:2}],
      items:[{id:newItem,list_id:newList,name:'New purchase',purchased:false,quantity:null,unit:null,version:1,created_at:new Date().toISOString()}]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  await worker.advance(key)
  expect(await worker.reconcile(key)).toBe(true)
  expect(rpc.mock.calls.map(([method])=>method)).toEqual(['apply_e4_list_intent_v2','pull_e4_account_changes_v2','snapshot_e4_account_changes'])
  expect(await db.readAccountCompletionRequests(account)).toEqual([])
  expect(await db.readAccountFeedPosition(account)).toBe('20')
  expect(await db.readAccountFeedLists(account)).toMatchObject([{id:newList,name:'Recovered later'}])
  expect(await db.readAccountItems(account)).toMatchObject([{id:newItem,listId:newList,name:'New purchase'}])
  expect((await db.readAccountListMappings(account)).find(row=>row.remoteListId===list)?.metadata).toBeUndefined()
  await db.close()
})

it('compares a claimed unknown expired operation without retrying, clearing the lock or rebinding its origin',async()=>{
  const {db,key,saved,item}=await fixture()
  const rpc=vi.fn().mockRejectedValueOnce(new Error('lost response'))
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost response')
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  rpc.mockResolvedValueOnce({data:unknown,error:null})
  await worker.advance(key)
  await expect(worker.retry(key)).rejects.toThrow('неизвестен')
  rpc.mockResolvedValueOnce({data:unknown,error:null})
    .mockResolvedValueOnce({data:{status:'active',list_id:key.remoteListId,item_id:null,expired:true,revision:3,kind:'permanent'},error:null})
    .mockResolvedValueOnce({data:{position:'9',lists:[{id:key.remoteListId,owner_id:key.accountId,name:'New name',
      kind:'permanent',position:0,revision:3}],items:[]},error:null})
    .mockResolvedValueOnce({data:unknown,error:null})
  const review=await worker.reviewClaimed(key)
  expect(review).toMatchObject({local:saved,receipt:{state:'unknown'},origins:[{expired:true}],serverPosition:'9',canDiscard:false})
  expect(await worker.discardReviewedUnsent(key,review!.generation)).toBe(false)
  expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.saved).toEqual(saved)
  expect(await db.readAccountItems(key.accountId)).toEqual([item])
  expect(await db.readAccountFeedPosition(key.accountId)).toBeUndefined()
  expect(rpc.mock.calls.map(([method])=>method)).toEqual(['apply_e4_list_intent_v2','inspect_e4_list_receipt_v2',
    'inspect_e4_list_receipt_v2','inspect_e4_removal_v2','snapshot_e4_account_changes','inspect_e4_list_receipt_v2'])
  await db.close()
})

it('persists an idempotent execution fence after a lost reply and commits only the freshly confirmed snapshot',async()=>{
  const {db,name,key,saved,item}=await fixture()
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const proof={status:'fenced',owner_id:key.accountId,operation_id:saved.identity.operationId,source:saved.payload.source,
    target:null,fenced_at:new Date().toISOString(),receipt:unknown}
  const lists=[{id:key.remoteListId,owner_id:key.accountId,name:'Renamed',kind:'oneoff',position:0,revision:3}]
  const snapshot={position:'10',lists,items:[]}
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('apply response lost')
    if(method==='fence_e4_list_intent_v2')return {data:proof,error:null}
    if(method==='inspect_e4_list_receipt_v2')return {data:unknown,error:null}
    if(method==='inspect_e4_removal_v2')return {data:{status:'unknown'},error:null}
    if(method==='snapshot_e4_account_changes')return {data:snapshot,error:null}
    throw new Error('Unexpected RPC '+method)
  })
  let worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('apply response lost')
  const before=(await worker.reviewClaimed(key))!
  expect(before.canAcceptCurrent).toBe(false)
  expect(await worker.confirmClaimedReview(key,before,'accept-current')).toBe(false)
  rpc.mockRejectedValueOnce(new Error('fence response lost'))
  await expect(worker.fenceClaimed(key,before.generation)).rejects.toThrow('fence response lost')
  await db.close()

  const reopened=createStorage(name)
  worker=createListIntentWorker(reopened,{rpc} as never,key.accountId,()=>true)
  expect(await worker.fenceClaimed(key,before.generation)).toMatchObject({kind:'saved',state:{fence:{fencedAt:proof.fenced_at}}})
  expect(await worker.cancel(key)).toEqual({kind:'stale'})
  const reviewed=(await worker.reviewClaimed(key))!
  expect(reviewed).toMatchObject({canAcceptCurrent:true,comparison:[{before:{name:'Groceries',kind:'permanent'},
    current:{name:'Renamed',kind:'oneoff'},items:[{itemId:item.id,current:null}]}]})
  lists[0].revision=4
  expect(await worker.confirmClaimedReview(key,reviewed,'accept-current')).toBe(false)
  expect(await reopened.readAccountItems(key.accountId)).toEqual([item])
  expect(await reopened.readAccountFeedPosition(key.accountId)).toBeUndefined()
  expect(await worker.confirmClaimedReview(key,(await worker.reviewClaimed(key))!,'accept-current')).toBe(true)
  expect(await reopened.readAccountCompletionRequests(key.accountId)).toEqual([])
  expect(await reopened.readAccountItems(key.accountId)).toEqual([])
  expect(await reopened.readAccountFeedPosition(key.accountId)).toBe('10')
  expect(await reopened.readAccountListOrigin(key.accountId,key.localListId)).toBeUndefined()
  expect(await worker.retry(key)).toEqual({kind:'stale'})
  expect(await worker.confirmClaimedReview(key,reviewed,'accept-current')).toBe(false)
  expect(rpc.mock.calls.filter(([method])=>method==='apply_e4_list_intent_v2')).toHaveLength(1)
  await reopened.close()
})

it('rejects another account fence and retains a fenced but unavailable list',async()=>{
  const {db,key,saved}=await fixture()
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const proof={status:'fenced',owner_id:crypto.randomUUID(),operation_id:saved.identity.operationId,source:saved.payload.source,
    target:null,fenced_at:new Date().toISOString(),receipt:unknown}
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('lost')
    if(method==='fence_e4_list_intent_v2')return {data:proof,error:null}
    if(method==='inspect_e4_list_receipt_v2')return {data:unknown,error:null}
    if(method==='inspect_e4_removal_v2')return {data:{status:'unknown'},error:null}
    return {data:{position:'9',lists:[],items:[]},error:null}
  })
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost')
  const state=(await db.readAccountCompletionRequests(key.accountId))[0].v2!
  await expect(worker.fenceClaimed(key,state.generation)).rejects.toThrow()
  proof.owner_id=key.accountId
  await worker.fenceClaimed(key,state.generation)
  const review=(await worker.reviewClaimed(key))!
  expect(review.comparison[0].current).toBeNull()
  expect(await worker.confirmClaimedReview(key,review,'accept-current')).toBe(false)
  expect(await db.hasAccountSyncWork(key.accountId)).toBe(true)
  await db.close()
})

it('reconciles a fenced partial archive without restoring its item or modifying the confirmed archive',async()=>{
  const {db,key,saved,item,envelope}=await fixture()
  const account=key.accountId,list=key.remoteListId,archiveId=crypto.randomUUID(),completedAt=new Date().toISOString()
  const version={name:item.name,purchased:true,quantity:null,unit:null}
  const receipt={...envelope('partial',1),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'archived',provenance:'applied',base_snapshot:{...version,version:1},
    final_snapshot:{...version,version:2,deleted:true},archive_id:archiveId,archive_ordinal:0,
    destination_list_id:null,destination_item_id:null}]}
  const proof={status:'fenced',owner_id:account,operation_id:saved.identity.operationId,source:saved.payload.source,
    target:null,fenced_at:completedAt,receipt}
  const items:{id:string;list_id:string;name:string;purchased:boolean;quantity:null;unit:null;version:number;created_at:string}[]=[]
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('lost')
    if(method==='fence_e4_list_intent_v2')return {data:proof,error:null}
    if(method==='inspect_e4_list_receipt_v2')return {data:receipt,error:null}
    if(method==='inspect_e4_removal_v2')return {data:{status:'unknown'},error:null}
    return {data:{position:'5',lists:[{id:list,owner_id:account,name:'Groceries',kind:'permanent',position:0,revision:3}],
      items},error:null}
  })
  const from=(table:string)=>{
    const data=table==='e4_archive_completions'?[{id:archiveId,owner_id:account,source_list_id:list,
      source_list_name:'Groceries',operation_id:saved.identity.operationId,completed_at:completedAt}]:
      [{completion_id:archiveId,source_item_id:item.id,name:item.name,ordinal:0,quantity:null,unit:null}]
    const query={select:()=>query,eq:()=>query,in:()=>query,order:()=>query,range:async()=>({data,error:null})}
    return query
  }
  const worker=createListIntentWorker(db,{rpc,from} as never,account,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost')
  await worker.fenceClaimed(key,1)
  const archives=await db.readAccountArchive(account)
  expect(archives).toMatchObject([{id:archiveId,items:[{name:item.name}]}])
  const inventory=await db.readListSyncWork(account)
  expect(inventory[0].listIntentItems).toEqual([{id:item.id,listId:key.localListId,name:item.name,outcome:'archived'}])
  expect(projectSyncWork(inventory,id=>id,id=>id,i=>i.name,false,false,()=>true)[0].children)
    .toEqual([{id:item.id,title:item.name,status:'Перемещён в архив'}])
  expect(completionItemIntents(inventory).has(item.id)).toBe(false)
  expect(await db.hasAccountSyncWork(account)).toBe(true)
  items.push({id:item.id,list_id:list,name:item.name,purchased:true,quantity:null,unit:null,
    version:2,created_at:new Date(item.createdAt).toISOString()})
  const contradictory=(await worker.reviewClaimed(key))!
  await expect(worker.confirmClaimedReview(key,contradictory,'accept-current')).rejects.toThrow()
  expect(await db.hasAccountSyncWork(account)).toBe(true)
  items.pop()
  const verified=(await worker.reviewClaimed(key))!
  expect(await worker.confirmClaimedReview(key,verified,'accept-current')).toBe(true)
  expect(await db.readAccountArchive(account)).toEqual(archives)
  expect(await db.readAccountItems(account)).toEqual([])
  expect(await db.hasAccountSyncWork(account)).toBe(false)
  await db.close()
})

it('projects the same durable operation into the workspace and exposes execution fencing only after comparison',async()=>{
  const {createListIntentIntegration}=await import('./list-intent-integration')
  const {projectIntentReview}=await import('../list-intent-workspace')
  const {db,key,saved}=await fixture()
  const [work]=await db.readListSyncWork(key.accountId)
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('lost')
    if(method==='inspect_e4_list_receipt_v2')return {data:unknown,error:null}
    if(method==='inspect_e4_removal_v2')return {data:{status:'unknown'},error:null}
    return {data:{position:'9',lists:[{id:key.remoteListId,owner_id:key.accountId,name:'Groceries',kind:'permanent',position:0,revision:2}],items:[]},error:null}
  })
  const integration=createListIntentIntegration(db,{rpc} as never,key.accountId,()=>true,()=>{})
  await expect(integration.process(key,work.listIds)).rejects.toThrow('lost')
  await integration.process(key,work.listIds)
  const [durable]=await db.readListSyncWork(key.accountId)
  expect(durable.listIntent).toEqual({key,status:'unknown'})
  const row={id:key.operationId,listIds:work.listIds,state:'error' as const,counted:true,title:'Завершение списка',description:''}
  expect(projectIntentReview(row,durable.listIntent!,undefined,true).actions?.map(a=>a.id)).toEqual(['intent-review'])
  const review=await integration.actions.run(durable.listIntent!,work.listIds,'intent-review')
  expect(projectIntentReview(row,durable.listIntent!,review,true).actions?.map(a=>a.id)).toEqual(['intent-review','intent-fence'])
  expect(await db.hasAccountSyncWork(key.accountId)).toBe(true)
  expect(await db.readListSyncWork(crypto.randomUUID())).toEqual([])
  await db.close()
})

it('captures a matching snapshot for a new operation and leaves an unavailable RPC in review without a server key',async()=>{
  const {enqueueCandidateCompletion}=await import('./list-intent-enqueue')
  const {db,key,item,request}=await fixture()
  const queued=(await db.readAccountCompletionRequests(key.accountId))[0]
  await db.discardUnsentListIntentReview(key,0)
  const remote=key.remoteListId,account=key.accountId
  const newRequest={...request,operationId:crypto.randomUUID()}
  await enqueueCandidateCompletion(db,newRequest,false,[item])
  expect((await db.readAccountCompletionRequests(account))[0].v2?.saved.identity.nonce).toBe(newRequest.operationId)
  expect((await db.readAccountCompletionRequests(account))[0].v2?.saved.identity.operationId).not.toBe(queued.v2?.saved.identity.operationId)
  await db.close()
  const noOrigin=createStorage('missing-origin-'+crypto.randomUUID())
  await noOrigin.bindAccountList(account,key.localListId,remote)
  await noOrigin.cacheAccountListMetadata(account,[{id:remote,ownerId:account,name:request.name,kind:'permanent',position:0,revision:1}])
  await noOrigin.saveAccountItem(account,item)
  await noOrigin.recordAccountItemVersion(account,remote,item.id,1)
  const rpc=vi.fn().mockResolvedValueOnce({data:null,error:{code:'42501'}})
  await enqueueCandidateCompletion(noOrigin,newRequest,false,[item],{client:{rpc} as never,isActive:()=>true})
  const [review]=await noOrigin.readAccountCompletionRequests(account)
  expect(review).toMatchObject({reviewOnly:true})
  expect(review.v2).toBeUndefined()
  const inventory = await noOrigin.readListSyncWork(account)
  const [projected] = projectSyncWork(inventory, id => id, id => id, row => row.name, true, true, () => true)
  expect(projected).toMatchObject({state:'waiting',description:'Ожидает сверки. Отправка не начиналась.'})
  expect(await noOrigin.hasAccountSyncWork(account)).toBe(true)
  expect(rpc.mock.calls.map(([name])=>name)).toEqual(['capture_e4_list_origin_v2'])
  await noOrigin.close()
})

it('releases a fenced operation over an absent list only after independently rechecking its deletion',async()=>{
  const {db,key,saved}=await fixture()
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const evidence={status:'deleted',list_id:key.remoteListId,item_id:null,expired:true,revision:3,
    evidence_operation_id:crypto.randomUUID()}
  const proof={status:'fenced',owner_id:key.accountId,operation_id:saved.identity.operationId,
    source:saved.payload.source,target:null,fenced_at:new Date().toISOString(),receipt:unknown}
  let retained=true
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('lost')
    if(method==='fence_e4_list_intent_v2')return {data:proof,error:null}
    if(method==='inspect_e4_list_receipt_v2')return {data:unknown,error:null}
    if(method==='inspect_e4_removal_v2')return {data:retained?evidence:{status:'unknown'},error:null}
    return {data:{position:'9',lists:[],items:[]},error:null}
  })
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost')
  await worker.fenceClaimed(key,1)
  const view=(await worker.reviewClaimed(key))!
  expect(view.canAcceptCurrent).toBe(true)
  retained=false
  expect(await worker.confirmClaimedReview(key,view,'accept-current')).toBe(false)
  expect(await db.hasAccountSyncWork(key.accountId)).toBe(true)
  retained=true
  expect(await worker.confirmClaimedReview(key,view,'accept-current')).toBe(true)
  expect(await db.readAccountFeedLists(key.accountId)).toEqual([])
  expect(await db.readAccountItems(key.accountId)).toEqual([])
  expect(await db.hasAccountSyncWork(key.accountId)).toBe(false)
  await db.close()
})


// Exercise the actual workspace projection and action dispatcher on a durable
// claimed row, not just a transport mock. No new destructive request is allowed.
it.each(['done','cancelled','conflict'] as const)('adopts a discovered %s receipt after unknown without replay',async outcome=>{
  const {createListIntentIntegration}=await import('./list-intent-integration')
  const {projectIntentReview}=await import('../list-intent-workspace')
  const {db,key,saved,item,envelope}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const metadata={id:list,owner_id:account,name:'Groceries',kind:'permanent',position:0,revision:outcome==='done'?3:2}
  const base={name:item.name,version:1,purchased:true,quantity:null,unit:null}
  const conflictId=crypto.randomUUID()
  const receipt=outcome==='cancelled'?envelope('cancelled',0):outcome==='conflict'?{
    ...envelope('partial',0),state:'conflict',conflicts:[{conflict_id:conflictId,list_id:list,subject_kind:'item',
      subject_id:item.id,revision:1,choices:['preserve','delete'],observed:{name:item.name}}]
  }:{
    ...envelope('done',1),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
      outcome:'deleted',provenance:'applied',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
      archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:3,outcome:'preserved',provenance:'applied',target_list_id:null,
      final_snapshot:{available:true,deleted:false,revision:3,name:'Groceries',kind:'permanent',items:{}}}]
  }
  let serverReceipt:unknown=unknown
  let changeBeforeAdoption=false,knownReads=0
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2')throw new Error('lost')
    if(method==='inspect_e4_list_receipt_v2'){
      if(changeBeforeAdoption&&++knownReads===3)return {data:unknown,error:null}
      return {data:serverReceipt,error:null}
    }
    if(method==='inspect_e4_removal_v2')return {data:{status:'active',list_id:list,item_id:null,expired:true,revision:metadata.revision,kind:'permanent'},error:null}
    if(method==='snapshot_e4_account_changes')return {data:{position:'9',lists:[metadata],items:outcome==='done'?[]:[
      {id:item.id,list_id:list,name:item.name,purchased:true,quantity:null,unit:null,version:1,created_at:new Date(item.createdAt).toISOString()}
    ]},error:null}
    throw new Error('Unexpected RPC '+method)
  })
  const integration=createListIntentIntegration(db,{rpc} as never,account,()=>true,()=>{})
  const [first]=await db.readListSyncWork(account)
  await expect(integration.process(key,first.listIds)).rejects.toThrow('lost')
  await integration.process(key,first.listIds)
  const [durable]=await db.readListSyncWork(account)
  expect(durable.listIntent?.status).toBe('unknown')
  serverReceipt=receipt
  const row={id:key.operationId,listIds:first.listIds,state:'error' as const,counted:true,title:'Завершение списка',description:''}
  // The two comparison reads agree, but evidence changes before recording.
  changeBeforeAdoption=true
  await expect(integration.actions.run(durable.listIntent!,first.listIds,'intent-review')).rejects.toThrow('Квитанция изменилась')
  expect((await db.readAccountCompletionRequests(account))[0].v2?.unknown).toBe(true)
  expect(await db.hasAccountSyncWork(account)).toBe(true)
  changeBeforeAdoption=false
  const view=await integration.actions.run(durable.listIntent!,first.listIds,'intent-review')
  if(outcome==='conflict'){
    const [remaining]=await db.readListSyncWork(account)
    expect(remaining.listIntent?.status).toBe('conflict')
    expect(view?.kind).toBe('claimed')
    const actions=projectIntentReview(row,remaining.listIntent!,view,true).actions?.map(a=>a.id)
    expect(actions).toContain('intent-choice:'+conflictId+':preserve')
    expect(actions).not.toContain('intent-accept-receipt')
    expect(await db.hasAccountSyncWork(account)).toBe(true)
  }else{
    expect(view).toBeUndefined()
    expect(await db.readAccountCompletionRequests(account)).toEqual([])
    expect(await db.hasAccountSyncWork(account)).toBe(false)
    expect(await db.readAccountItems(account)).toEqual(outcome==='done'?[]:[item])
  }
  expect(rpc.mock.calls.filter(([method])=>method==='apply_e4_list_intent_v2')).toHaveLength(1)
  await db.close()
})

it('adopts a cancellation during the ordinary sync cycle without opening the workspace',async()=>{
  const {createListIntentIntegration}=await import('./list-intent-integration')
  const {db,key,saved,item,envelope}=await fixture()
  const unknown={operation_id:saved.identity.operationId,state:'unknown'}
  const rpc=vi.fn().mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce({data:unknown,error:null})
    .mockResolvedValueOnce({data:{status:'unknown'},error:null})
    .mockResolvedValueOnce({data:envelope('cancelled',0),error:null})
  const integration=createListIntentIntegration(db,{rpc} as never,key.accountId,()=>true,()=>{})
  const [work]=await db.readListSyncWork(key.accountId)
  await expect(integration.process(key,work.listIds)).rejects.toThrow('lost')
  await integration.process(key,work.listIds)
  expect((await db.readListSyncWork(key.accountId))[0].listIntent?.status).toBe('unknown')
  await integration.process(key,work.listIds)
  expect(await db.hasAccountSyncWork(key.accountId)).toBe(false)
  expect(await db.readAccountItems(key.accountId)).toEqual([item])
  expect(rpc.mock.calls.map(([method])=>method)).toEqual(['apply_e4_list_intent_v2',
    'inspect_e4_list_receipt_v2','inspect_e4_removal_v2','inspect_e4_list_receipt_v2'])
  await db.close()
})


it('reconciles an equivalent recovery receipt without expecting the unused reserved UUID',async()=>{
  const {db,key,saved,item,envelope}=await fixture()
  const existing=crypto.randomUUID(),reserved=crypto.randomUUID(),account=key.accountId,list=key.remoteListId
  const base={name:item.name,purchased:true,version:1,quantity:null,unit:null}
  const equivalent={...base,name:'MILK',purchased:false,deleted:false}
  const receipt={...envelope('done',1),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'reconciled',provenance:'resolved',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:4,outcome:'preserved',provenance:'applied',target_list_id:null,
      final_snapshot:{available:true,deleted:false,revision:4,name:'Groceries',kind:'permanent',items:{}}}],
    decisions:[{decision_id:crypto.randomUUID(),conflict_id:crypto.randomUUID(),conflict_revision:1,choice:'restore_purchase',
      details:{},new_list_id:null,new_item_id:reserved,result:{choice:'restore_purchase',subject_id:item.id,
        equivalent_item_id:existing,equivalent_snapshot:equivalent}}]}
  const {parseListIntentReceipt}=await import('./list-intent-origin')
  expect(parseListIntentReceipt(receipt,saved).state).toBe('done')
  const bad=structuredClone(receipt)
  bad.decisions[0].result.equivalent_snapshot.name='Different'
  expect(()=>parseListIntentReceipt(bad,saved)).toThrow()
  const rpc=vi.fn().mockResolvedValueOnce({data:receipt,error:null})
    .mockResolvedValueOnce({data:{position:'9',lists:[{id:list,owner_id:account,name:'Groceries',kind:'permanent',position:0,revision:4}],
      items:[{id:existing,list_id:list,name:'MILK',purchased:false,quantity:null,unit:null,version:1,
        created_at:new Date(item.createdAt).toISOString()}]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  await worker.advance(key)
  expect(await db.hasAccountSyncWork(account)).toBe(true)
  expect(await worker.reconcile(key)).toBe(true)
  expect(await db.readAccountItems(account)).toMatchObject([{id:existing,name:'MILK',purchased:false}])
  expect(await db.hasAccountSyncWork(account)).toBe(false)
  expect(await db.readAccountPending(account)).toEqual([])
  await db.close()
})


it('projects exact saved partial outcomes and item conflicts across restart and unknown inspection',async()=>{
  const {db,name,key,item,envelope,request}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId,local=key.localListId
  await db.discardUnsentListIntentReview(key,0)
  const others=[createItem(local,'Preserved'),createItem(local,'Disputed'),createItem(local,'Pending')]
  for(const other of others){await db.saveAccountItem(account,other);await db.recordAccountItemVersion(account,list,other.id,1)}
  const all=[item,...others]
  const origin=(await db.readAccountListOrigin(account,local))!
  const next={...origin,marker:crypto.randomUUID(),snapshot:{...origin.snapshot,items:all.map(i=>({
    id:i.id,name:i.name,purchased:i.purchased,quantity:i.quantity??null,unit:i.unit??null,version:1,createdAt:new Date(i.createdAt).toISOString()}))}}
  expect(await db.cacheAccountListOrigins(account,[next])).toBe(true)
  const prepared=await makeSavedListIntent(next,key.operationId,request.mode)
  await db.queueAccountCompletion(request,false,prepared)
  const fields=(i:typeof item)=>({name:i.name,purchased:i.purchased,quantity:i.quantity??null,unit:i.unit??null,version:1})
  const result=(i:typeof item,outcome:'deleted'|'preserved')=>({item_id:i.id,list_id:list,base_version:1,
    final_version:outcome==='deleted'?2:1,outcome,provenance:'applied',base_snapshot:fields(i),
    final_snapshot:{...fields(i),version:outcome==='deleted'?2:1,deleted:outcome==='deleted'},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null})
  const receipt={...envelope('partial',1),operation_id:prepared.identity.operationId,
    objects:[result(item,'deleted'),result(others[0],'preserved')],
    conflicts:[{conflict_id:crypto.randomUUID(),list_id:list,subject_kind:'item',subject_id:others[1].id,
      revision:1,choices:['preserve','delete'],observed:{name:others[1].name}}]}
  const rpc=vi.fn().mockResolvedValueOnce({data:receipt,error:null})
  let coordinator=createListIntentWorker(db,{rpc} as never,account,()=>true)
  await coordinator.advance(key)
  await expect(coordinator.cancel(key)).rejects.toThrow()
  const check=async(storage:ReturnType<typeof createStorage>,unknown=false)=>{
    const inventory=await storage.readListSyncWork(account)
    expect(inventory).toHaveLength(1)
    const [row]=projectSyncWork(inventory,id=>id,id=>id,i=>i.name,false,false,()=>true)
    const statuses=Object.fromEntries(row.children!.map(c=>[c.id,c.status]))
    expect(statuses).toEqual({[item.id]:'Удалён без архива',[others[0].id]:'Сохранён',
      [others[1].id]:unknown?'Требуется сверка':'Требуется решение',[others[2].id]:'Ожидает удаления без архива'})
    expect(row.conflictItemIds).toEqual(unknown?[]:[others[1].id])
    expect(listIntentItemIndicators(inventory).get(others[1].id)).toBe(unknown?'error':'conflict')
    expect(listIntentItemIndicators(inventory).get(others[2].id)).toBe(unknown?'error':'waiting')
    expect(completionItemIntents(inventory).has(others[0].id)).toBe(false)
    expect((await storage.readAccountItems(account)).map(i=>i.id)).not.toContain(item.id)
    expect(await storage.hasAccountSyncWork(account)).toBe(true)
    await expect(storage.saveAccountItem(account,createItem(local,'Blocked'))).rejects.toThrow()
    expect(await storage.readListSyncWork(crypto.randomUUID())).toEqual([])
  }
  await check(db)
  await db.close()
  const reopened=createStorage(name)
  try{
    await check(reopened)
    rpc.mockResolvedValueOnce({data:{operation_id:prepared.identity.operationId,state:'unknown'},error:null})
    coordinator=createListIntentWorker(reopened,{rpc} as never,account,()=>true)
    await coordinator.advance(key)
    await check(reopened,true)
    expect((await reopened.readAccountCompletionRequests(account))[0].v2?.saved).toEqual(prepared)
  }finally{await reopened.close()}
})


it('retains the claimed immutable queue and list lock when the server refuses a new fence for capacity',async()=>{
  const {db,name,key,saved,item}=await fixture()
  const rpc=vi.fn().mockRejectedValueOnce(new Error('lost apply reply'))
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost apply reply')
  rpc.mockResolvedValueOnce({data:{operation_id:saved.identity.operationId,state:'unknown'},error:null})
  await worker.advance(key)
  const before=(await db.readAccountCompletionRequests(key.accountId))[0].v2!
  expect(before.unknown).toBe(true)
  const rejection={code:'54000',message:'Fence account rate exhausted'}
  rpc.mockResolvedValueOnce({data:null,error:rejection})
  await expect(worker.fenceClaimed(key,before.generation)).rejects.toEqual(rejection)
  expect((await db.readAccountCompletionRequests(key.accountId))[0].v2).toEqual(before)
  await db.close()
  const reopened=createStorage(name)
  try{
    expect(await reopened.hasAccountSyncWork(key.accountId)).toBe(true)
    expect(await reopened.readAccountItems(key.accountId)).toEqual([item])
    expect((await reopened.readAccountCompletionRequests(key.accountId))[0].v2).toEqual(before)
    await expect(reopened.saveAccountItem(key.accountId,createItem(key.localListId,'Blocked'))).rejects.toThrow()
    const worker=createListIntentWorker(reopened,{rpc} as never,key.accountId,()=>true)
    // An actual read-only review is still available at capacity, but cannot
    // release the queue solely on the strength of the current snapshot.
    const unknown={operation_id:saved.identity.operationId,state:'unknown'}
    rpc.mockResolvedValueOnce({data:unknown,error:null})
      .mockResolvedValueOnce({data:{status:'active',list_id:key.remoteListId,item_id:null,expired:true,revision:3,kind:'permanent'},error:null})
      .mockResolvedValueOnce({data:{position:'9',lists:[{id:key.remoteListId,owner_id:key.accountId,name:'New name',
        kind:'permanent',position:0,revision:3}],items:[]},error:null})
      .mockResolvedValueOnce({data:unknown,error:null})
    const review=(await worker.reviewClaimed(key))!
    expect(review).toMatchObject({canAcceptCurrent:false,canDiscard:false,local:saved})
    expect(await worker.confirmClaimedReview(key,review,'accept-current')).toBe(false)
    expect((await reopened.readAccountCompletionRequests(key.accountId))[0].v2).toEqual(before)
    const fencedAt=new Date().toISOString()
    rpc.mockResolvedValueOnce({data:{status:'fenced',owner_id:key.accountId,operation_id:saved.identity.operationId,
      source:saved.payload.source,target:null,fenced_at:fencedAt,receipt:{operation_id:saved.identity.operationId,state:'unknown'}},error:null})
    expect(await worker.fenceClaimed(key,before.generation)).toMatchObject({kind:'saved',state:{saved,fence:{fencedAt}}})
    expect(await reopened.hasAccountSyncWork(key.accountId)).toBe(true)
    const calls=rpc.mock.calls.filter(call=>call[0]==='fence_e4_list_intent_v2')
    expect(calls).toHaveLength(2);expect(calls[0]).toEqual(calls[1])
    expect(rpc.mock.calls.filter(call=>call[0]==='apply_e4_list_intent_v2')).toHaveLength(1)
  }finally{await reopened.close()}
})

it('compares a claimed legacy completion after reload without adopting even a matching cloud state',async()=>{
  const {db,name,key,item,request}=await fixture()
  await db.discardUnsentListIntentReview(key,0)
  await db.queueAccountCompletion(request,false)
  const intent={...key,mode:request.mode,expectedRevision:2,itemIds:[item.id],createdAt:100}
  await db.beginAccountCompletion(intent,true)
  await db.close()
  const reopened=createStorage(name)
  try {
    const rpc=vi.fn(async()=>({data:{position:'9',lists:[],items:[]},error:null}))
    const work=(await reopened.readListSyncWork(key.accountId))[0]
    expect(work.legacyReview).toEqual(key)
    const worker=createListIntentWorker(reopened,{rpc} as never,key.accountId,()=>true)
    const review=await worker.reviewLegacy(key)
    expect(review).toMatchObject({local:{key,mode:'all_purchased',source:{revision:2,itemIds:[item.id],
      items:[[item.id,'Milk',true,null,null]]}},server:[]})
    expect(rpc.mock.calls).toEqual([['snapshot_e4_account_changes',{p_account:key.accountId}]])
    expect(await reopened.readAccountCompletions(key.accountId)).toEqual([intent])
    expect(await reopened.readAccountItems(key.accountId)).toEqual([item])
    expect(await reopened.discardUnsentListIntentReview(key,0)).toBe(false)
    await expect(worker.reviewLegacy({...key,accountId:crypto.randomUUID()})).rejects.toThrow('Аккаунт изменился')
    expect(rpc).toHaveBeenCalledTimes(1)
    rpc.mockImplementationOnce(async()=>{
      await reopened.discardRejectedCompletion(intent)
      return {data:{position:'10',lists:[],items:[]},error:null}
    })
    expect(await worker.reviewLegacy(key)).toBeUndefined()
  } finally { await reopened.close() }
})


it('records confirmed archive priority once, keeps the notice after restart and settles without a user decision',async()=>{
  const {db,name,key,saved,item,envelope}=await fixture('none_purchased')
  const account=key.accountId,list=key.remoteListId,archiveId=crypto.randomUUID(),priorOperation=crypto.randomUUID(),
    completedAt=new Date().toISOString()
  const metadata={id:list,ownerId:account,name:'Groceries',kind:'permanent' as const,position:0,revision:2}
  const base={name:item.name,purchased:true,quantity:null,unit:null,version:1}
  await db.applyAccountFeed(account,undefined,'10',[
    {entity:'list',listId:list,metadata},
    {entity:'item',listId:list,itemId:item.id,item:{...item,listId:list,version:1,createdAt:new Date(item.createdAt).toISOString()}},
  ],true,()=>true,{kind:'snapshot',accountId:account,position:'10',changes:[]})
  const result={...envelope('done',1),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'archived',provenance:'archive_priority',base_snapshot:base,
    final_snapshot:{...base,version:2,deleted:true},archive_id:archiveId,archive_ordinal:0,
    destination_list_id:null,destination_item_id:null}],lists:[{list_id:list,base_revision:2,final_revision:3,
      outcome:'preserved',provenance:'applied',target_list_id:null,final_snapshot:{available:true,deleted:false,
        revision:3,name:'Groceries',kind:'permanent',items:{}}}]}
  let validProof=false
  const from=(table:string)=>{
    const data=table==='e4_archive_completions'?[{id:archiveId,owner_id:account,source_list_id:list,
      source_list_name:'Groceries',operation_id:priorOperation,completed_at:completedAt}]:
      [{completion_id:archiveId,source_item_id:item.id,name:item.name,ordinal:0,quantity:null,unit:null}]
    const query={select:()=>query,eq:()=>query,in:()=>query,order:()=>query,range:async()=>({data:validProof?data:[],error:null})}
    return query
  }
  const rpc=vi.fn(async(method:string)=>{
    if(method==='apply_e4_list_intent_v2'||method==='inspect_e4_list_receipt_v2')return {data:result,error:null}
    if(method==='pull_e4_account_changes_v2')return {data:{head:'12',through:'12',events:[
      {event_position:'11',entity:'item',list_id:list,entity_id:item.id,deleted:true,snapshot:null,
        semantics:{operation_id:saved.identity.operationId,event_reason:'archived',source_name:item.name,archive_id:archiveId}},
      {event_position:'12',entity:'list',list_id:list,entity_id:list,deleted:false,
        snapshot:{id:list,owner_id:account,name:'Groceries',kind:'permanent',position:0,revision:3}},
    ]},error:null}
    throw new Error('Unexpected request '+method)
  })
  const worker=createListIntentWorker(db,{rpc,from} as never,account,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('Архивная квитанция не подтверждена')
  expect((await db.readAccountSemanticState(account))?.archivePriorityNotice).toBeUndefined()
  expect(await db.hasAccountSyncWork(account)).toBe(true)
  validProof=true
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  const pending=(await db.readAccountSemanticState(account))?.archivePriorityNotice
  expect(pending).toEqual({key:saved.identity.operationId+':1',count:1})
  const history=await db.readAccountArchive(account)
  expect(history).toMatchObject([{id:archiveId,operationId:priorOperation,items:[{name:item.name,ordinal:0}]}])
  await db.close()
  const reopened=createStorage(name)
  const again=createListIntentWorker(reopened,{rpc,from} as never,account,()=>true)
  expect((await reopened.readAccountSemanticState(account))?.archivePriorityNotice).toEqual(pending)
  await again.advance(key)
  expect(await again.reconcile(key)).toBe(true)
  expect(await reopened.hasAccountSyncWork(account)).toBe(false)
  expect(await reopened.readAccountItems(account)).toEqual([])
  expect(await reopened.readAccountArchive(account)).toEqual(history)
  expect((await reopened.readAccountSemanticState(account))?.archivePriorityNotice).toEqual(pending)
  expect(await reopened.acknowledgeArchivePriorityNotice(crypto.randomUUID(),pending!.key)).toBe(false)
  expect(await reopened.acknowledgeArchivePriorityNotice(account,'stale')).toBe(false)
  expect(await reopened.acknowledgeArchivePriorityNotice(account,pending!.key)).toBe(true)
  expect(await reopened.acknowledgeArchivePriorityNotice(account,pending!.key)).toBe(false)
  expect(await again.reconcile(key)).toBe(false)
  expect((await reopened.readAccountSemanticState(account))?.archivePriorityNotice).toBeUndefined()
  expect(rpc.mock.calls.map(([method])=>method)).toEqual([
    'apply_e4_list_intent_v2','inspect_e4_list_receipt_v2','pull_e4_account_changes_v2'])
  await reopened.close()
})


it('060 reconciles an equivalent list without consuming the reserved ID or the independent destination queue',async()=>{
  const {db,key,saved,item,envelope}=await fixture()
  const account=key.accountId,list=key.remoteListId,target=crypto.randomUUID(),reserved=crypto.randomUUID()
  const targetLocal='independent-destination'
  await db.bindAccountList(account,targetLocal,target)
  const targetMetadata={id:target,ownerId:account,name:'groceries',kind:'oneoff' as const,symbol:'🎁',position:1,revision:7,sortMode:'quantity-desc' as const,sortRevision:2}
  const targetItem=createItem(targetLocal,'Tea')
  await db.cacheAccountListMetadata(account,[targetMetadata])
  await db.saveAccountItem(account,targetItem)
  await db.recordAccountItemVersion(account,target,targetItem.id,1)
  await db.queueLocalListChange(account,targetLocal,'rename','Renamed locally')
  await db.queueAccountListSort(account,targetLocal,'name-asc')
  const metadataQueue=await db.readLocalListChanges(account)
  const sortQueue=await db.readPendingAccountListSorts(account)
  const originalMapping=(await db.readAccountListMappings(account)).find(row=>row.remoteListId===target)
  const base={name:item.name,purchased:true,version:1,quantity:null,unit:null}
  const incoming={name:'Groceries',kind:'permanent',symbol:'🛒'}
  const candidate={id:target,name:'groceries',kind:'oneoff',symbol:'🎁',revision:7}
  const receipt={...envelope('done',2),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'reconciled',provenance:'resolved',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:3,outcome:'reconciled',provenance:'resolved',target_list_id:null,
      final_snapshot:{available:true,deleted:true,revision:3,name:'Groceries',kind:'permanent',items:{}}}],
    decisions:[{decision_id:crypto.randomUUID(),conflict_id:crypto.randomUUID(),conflict_revision:2,choice:'restore_list',
      details:{restore_version:1,action:'keep_existing',expected:candidate},new_list_id:reserved,new_item_id:null,
      result:{choice:'restore_list',subject_id:list,incoming,equivalent_list_id:target,equivalent_snapshot:candidate}}]}
  const rpc=vi.fn().mockResolvedValueOnce({data:receipt,error:null})
    .mockResolvedValueOnce({data:{position:'9',lists:[{id:target,owner_id:account,name:'groceries',kind:'oneoff',symbol:'🎁',
      position:1,revision:7,sort_mode:'quantity-desc',sort_revision:2}],
      items:[{id:targetItem.id,list_id:target,name:targetItem.name,purchased:false,quantity:null,unit:null,version:1,
        created_at:new Date(targetItem.createdAt).toISOString()}]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,account,()=>true)
  try{
    await worker.advance(key)
    expect(await worker.reconcile(key)).toBe(true)
    expect(await db.readAccountCompletionRequests(account)).toEqual([])
    expect(await db.readAccountItems(account)).toEqual([targetItem])
    const mappings=await db.readAccountListMappings(account)
    expect(mappings.some(row=>row.remoteListId===reserved)).toBe(false)
    expect(mappings.find(row=>row.remoteListId===list)?.metadata).toBeUndefined()
    expect(mappings.find(row=>row.remoteListId===target)).toMatchObject({
      localListId:targetLocal,remoteListId:target,metadata:originalMapping!.metadata,
      pendingMetadata:originalMapping!.pendingMetadata,pendingSort:originalMapping!.pendingSort})
    expect(await db.readLocalListChanges(account)).toEqual(metadataQueue)
    expect(await db.readPendingAccountListSorts(account)).toEqual(sortQueue)
    expect(await db.hasAccountSyncWork(account)).toBe(true)
    expect(await db.readAccountArchive(account)).toBeNull()
  }finally{await db.close()}
})


it('060 presents a reviewed candidate, proposes a free name and sends the exact editable choice via the durable worker',async()=>{
  for(const flag of ['VITE_CLOUD_LIST_EQUIVALENCE','VITE_LIST_INTENTS_V2','VITE_CLOUD_LIST_SYMBOLS','VITE_CLOUD_LIST_SORT','VITE_SYNC_EVENTS'])
    vi.stubEnv(flag,'true')
  const {db,key,saved,item,envelope}=await fixture()
  const account=key.accountId,list=key.remoteListId,target=crypto.randomUUID(),occupied=crypto.randomUUID()
  const cid=crypto.randomUUID(),candidate={id:target,name:'Groceries',kind:'oneoff',symbol:'🎁',revision:4}
  const incoming={name:'Groceries',kind:'permanent',symbol:'🛒'}
  const source={available:true,deleted:true,revision:3,name:'Groceries',kind:'permanent',items:{}}
  const conflict={conflict_id:cid,list_id:list,subject_kind:'list',subject_id:list,revision:1,
    observed:{[list]:source},choices:['accept_current','restore_list']}
  const initial={...envelope('partial',1),conflicts:[conflict]}
  const reviewed={...initial,conflicts:[{...conflict,revision:2,restore_review:{incoming,candidate,reason:'conflict'}}]}
  const newList=crypto.randomUUID(),newName='Groceries cottage'
  const details={restore_version:1,action:'separate',expected:candidate,new_name:newName}
  const base={name:item.name,purchased:true,version:1,quantity:null,unit:null}
  const final={...envelope('done',3),objects:[{item_id:item.id,list_id:list,base_version:1,final_version:2,
    outcome:'reconciled',provenance:'resolved',base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},
    archive_id:null,archive_ordinal:null,destination_list_id:null,destination_item_id:null}],
    lists:[{list_id:list,base_revision:2,final_revision:3,outcome:'reconciled',provenance:'resolved',target_list_id:null,final_snapshot:source}],
    decisions:[{decision_id:crypto.randomUUID(),conflict_id:cid,conflict_revision:2,choice:'restore_list',details,
      new_list_id:newList,new_item_id:null,result:{choice:'restore_list',subject_id:list,incoming,
        new_list_id:newList,restored_snapshot:{id:newList,name:newName,kind:'permanent',symbol:'🛒',revision:0}}}]}
  let serverReceipt:unknown=initial
  const rpc=vi.fn(async(method:string,args:Record<string,unknown>)=>{
    if(method==='apply_e4_list_intent_v2'||method==='inspect_e4_list_receipt_v2')return {data:serverReceipt,error:null}
    if(method==='inspect_e4_removal_v2')return {data:{status:'deleted',list_id:list,item_id:null,expired:false,
      revision:3,evidence_operation_id:crypto.randomUUID()},error:null}
    if(method==='resolve_e4_list_restore_v2'){
      const d=args.p_details as Record<string,unknown>
      if(d.action==='start'){serverReceipt=reviewed;return {data:reviewed,error:null}}
      expect(d).toEqual(details)
      expect((await db.readAccountCompletionRequests(account))[0].v2?.command?.decision?.details).toEqual(details)
      serverReceipt=final;return {data:final,error:null}
    }
    if(method==='snapshot_e4_account_changes')return {data:{position:'9',lists:[
      {id:target,owner_id:account,name:candidate.name,kind:candidate.kind,symbol:candidate.symbol,position:0,revision:4},
      {id:occupied,owner_id:account,name:'Groceries (2)',kind:'permanent',symbol:'🛒',position:1,revision:0},
      ...(serverReceipt===final?[{id:newList,owner_id:account,name:newName,kind:'permanent',symbol:'🛒',position:2,revision:0}]:[])
    ],items:[]},error:null}
    throw new Error('Unexpected RPC '+method)
  })
  try{
    const {createListIntentIntegration}=await import('./list-intent-integration')
    const {projectIntentReview}=await import('../list-intent-workspace')
    const integration=createListIntentIntegration(db,{rpc} as never,account,()=>true,()=>{})
    const getWork=async()=>(await db.readListSyncWork(account)).find(row=>row.id===key.operationId)!
    const initialWork=await getWork()
    await integration.process(key,initialWork.listIds)
    const work=await getWork()
    const row={id:key.operationId,listIds:work.listIds,state:'conflict' as const,counted:true,title:'Завершение списка',description:''}
    let view=await integration.actions.run(work.listIntent!,work.listIds,'intent-review')
    expect(projectIntentReview(row,work.listIntent!,view,true).actions?.map(a=>a.id)).toContain('intent-restore:'+cid+':1:start')
    view=await integration.actions.run(work.listIntent!,work.listIds,'intent-restore:'+cid+':1:start',view)
    const next=await getWork(),actions=projectIntentReview(row,next.listIntent!,view,true).actions!
    const prefix='intent-restore:'+cid+':2:'
    expect(actions.map(a=>a.id)).toEqual(expect.arrayContaining([prefix+'keep_existing',prefix+'apply_incoming',prefix+'separate']))
    expect(actions.find(a=>a.id===prefix+'separate')?.nameInput?.initial).toBe('Groceries (3)')
    await expect(integration.actions.run(next.listIntent!,next.listIds,'intent-restore:'+cid+':1:start',view)).rejects.toThrow()
    expect(await integration.actions.run(next.listIntent!,next.listIds,prefix+'separate',view,newName)).toBeUndefined()
    expect(await db.readAccountCompletionRequests(account)).toEqual([])
    expect(await db.readAccountFeedLists(account)).toEqual(expect.arrayContaining([expect.objectContaining({id:newList,name:newName})]))
  }finally{await db.close();vi.unstubAllEnvs()}
})

it('wakes existing recovery after unsent discard so a durable deferred removal clears with the same cursor', async () => {
  const { createListIntentIntegration } = await import('./list-intent-integration')
  const { db, key, item } = await fixture()
  const { accountId, remoteListId } = key
  await db.applyAccountFeed(accountId, undefined, '1', [], true, () => true)
  await db.applyAccountFeed(accountId, '1', '2', [
    {entity:'item', listId:remoteListId, itemId:item.id, item:null},
  ], false, () => true)
  const archive = await db.readAccountArchive(accountId)
  const work = (await db.readListSyncWork(accountId)).find(row => row.listIntent)!
  expect(await db.readAccountItems(accountId)).toEqual([item])
  expect((await db.readListSyncWork(accountId)).some(row => row.kind === 'feed')).toBe(true)
  const rpc = vi.fn()
  let resumed: Promise<boolean> | undefined
  const onChanged = vi.fn((_domainChanged?: boolean, released?: boolean) => {
    if (released) resumed = db.applyAccountFeed(accountId, '2', '2', [], false, () => true)
  })
  const integration = createListIntentIntegration(db, {rpc} as never, accountId, () => true, onChanged)
  const local = (await db.readUnsentListIntentReview(key))!
  await integration.actions.run(work.listIntent!, work.listIds, 'intent-discard', {kind:'unsent', review:{local, current: []} as never})
  expect(onChanged).toHaveBeenCalledExactlyOnceWith(false, true, false)
  expect(await resumed).toBe(true)
  expect(await db.readListSyncWork(accountId)).toEqual([])
  expect(await db.readAccountItems(accountId)).toEqual([])
  expect(await db.readAccountArchive(accountId)).toEqual(archive)
  expect(rpc).not.toHaveBeenCalled()
  await db.close()
})

it.each([false,true])('replays a lost apply only with fresh scoped evidence (expired=%s)',async expired=>{
  const {db,name,key,saved,envelope}=await fixture()
  const rpc=vi.fn().mockRejectedValueOnce(new Error('lost before commit'))
  await expect(createListIntentWorker(db,{rpc} as never,key.accountId,()=>true).recover(key)).rejects.toThrow('lost before commit')
  await db.close()
  const reopened=createStorage(name)
  try {
    rpc.mockResolvedValueOnce({data:{operation_id:saved.identity.operationId,state:'unknown'},error:null})
    rpc.mockResolvedValueOnce({data:{status:'active',list_id:key.remoteListId,item_id:null,revision:0,kind:'permanent',expired},error:null})
    if(!expired)rpc.mockResolvedValueOnce({data:envelope('done',0),error:null})
    const result=await createListIntentWorker(reopened,{rpc} as never,key.accountId,()=>true).recover(key)
    const [row]=await reopened.readAccountCompletionRequests(key.accountId)
    expect(row.v2?.saved).toEqual(saved)
    if(expired){
      expect(result).toMatchObject({kind:'saved',state:{unknown:true,command:{action:'apply'}}})
      expect(rpc).toHaveBeenCalledTimes(3)
    }else{
      expect(result).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
      expect(rpc.mock.calls[3]).toEqual(rpc.mock.calls[0])
    }
  }finally{await reopened.close()}
})
