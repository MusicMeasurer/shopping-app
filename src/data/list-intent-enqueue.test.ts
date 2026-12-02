import 'fake-indexeddb/auto'
import {expect,it,vi} from 'vitest'
import {createStorage,type Storage} from './storage'
import {createItem,type Item} from '../domain/shopping'
import {enqueueCandidateCompletion,enqueueCandidateMerge,primeListIntentOrigin} from './list-intent-enqueue'
import type {ListOrigin} from './list-intent-origin'

async function list(db:Storage,accountId:string,localListId:string,name:string,itemName:string){
  const remoteListId=crypto.randomUUID(),item=createItem(localListId,itemName)
  const metadata={id:remoteListId,ownerId:accountId,name,kind:'permanent' as const,position:0,revision:1}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[metadata],{partial:true})
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:'2020-01-01T00:00:00Z',
    snapshot:{kind:metadata.kind,name,revision:1,items:[{id:item.id,version:1,name:item.name,purchased:item.purchased,
      quantity:item.quantity??null,unit:item.unit??null,createdAt:new Date(item.createdAt).toISOString()}]}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  return {remoteListId,item,metadata,origin}
}
function fresh(origin:ListOrigin,snapshot:ListOrigin['snapshot']=origin.snapshot):ListOrigin{
  return {...origin,marker:crypto.randomUUID(),issuedAt:'2026-11-30T12:00:00Z',snapshot}
}
function wire(origin:ListOrigin){
  return {owner_id:origin.ownerId,list_id:origin.listId,marker:origin.marker,issued_at:origin.issuedAt,
    snapshot:{...origin.snapshot,items:origin.snapshot.items.map(({createdAt,...item})=>({...item,created_at:createdAt}))}}
}
function request(accountId:string,localListId:string,remoteListId:string,name:string){
  return {accountId,localListId,remoteListId,name,operationId:crypto.randomUUID(),createdAt:100,mode:'all_purchased' as const}
}
const server=(rpc:ReturnType<typeof vi.fn>)=>({client:{rpc} as never,isActive:()=>true})

it.each(['rename','remote-item','expired-marker'] as const)('captures the current origin for a new online intention after %s',async scenario=>{
  const db=createStorage('origin-refresh-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {remoteListId,item,metadata,origin}=await list(db,accountId,'source','Groceries','Milk')
    let current:Item=item
    let snapshot=origin.snapshot
    if(scenario==='rename'){
      await db.cacheAccountListMetadata(accountId,[{...metadata,name:'Renamed',revision:2}])
      snapshot={...snapshot,name:'Renamed',revision:2}
    }else if(scenario==='remote-item'){
      current={...item,name:'Green tea'}
      await db.saveAccountItem(accountId,current)
      await db.recordAccountItemVersion(accountId,remoteListId,item.id,2)
      await db.cacheAccountListMetadata(accountId,[{...metadata,revision:2}])
      snapshot={...snapshot,revision:2,items:[{...snapshot.items[0],name:current.name,version:2}]}
    }
    const next=fresh(origin,snapshot),rpc=vi.fn().mockResolvedValue({data:wire(next),error:null})
    expect((await db.readAccountListOrigin(accountId,'source'))?.marker).toBe(origin.marker)
    await enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,snapshot.name),false,[current],server(rpc))
    const [queued]=await db.readAccountCompletionRequests(accountId)
    expect(queued.v2?.saved.identity.marker).toBe(next.marker)
    expect(queued.v2?.saved.payload.expected).toMatchObject({source:{name:snapshot.name,items:{[item.id]:{
      name:current.name,version:snapshot.items[0].version}}}})
    expect(queued.reviewOnly).toBeUndefined()
    expect((await db.readAccountListOrigin(accountId,'source'))?.marker).toBe(next.marker)
    expect(rpc.mock.calls).toEqual([['capture_e4_list_origin_v2',{p_list:remoteListId}]])
    // Even a newer matching capture cannot replace a marker used by this queue.
    expect(await db.canRefreshAccountListOrigins(accountId,['source'])).toBe(false)
    expect(await db.cacheAccountListOrigins(accountId,[{...next,marker:crypto.randomUUID()}])).toBe(false)
    expect((await db.readAccountCompletionRequests(accountId))[0].v2?.saved).toEqual(queued.v2?.saved)
  }finally{await db.close()}
})

it('primes a stale unused origin after confirmed metadata changes without polling an unchanged list',async()=>{
  const db=createStorage('origin-prime-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {metadata,origin}=await list(db,accountId,'source','Groceries','Milk')
    await db.cacheAccountListMetadata(accountId,[{...metadata,kind:'oneoff',revision:2}])
    const next=fresh(origin,{...origin.snapshot,kind:'oneoff',revision:2})
    const rpc=vi.fn().mockResolvedValue({data:wire(next),error:null})
    await primeListIntentOrigin(db,accountId,'source',server(rpc))
    expect(await db.readAccountListOrigin(accountId,'source')).toEqual(next)
    await primeListIntentOrigin(db,accountId,'source',server(rpc))
    expect(rpc).toHaveBeenCalledTimes(1)
  }finally{await db.close()}
})

it('preserves the old marker and ordinary dependency when a new intent has pending edits',async()=>{
  const db=createStorage('origin-dependency-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {remoteListId,item,origin}=await list(db,accountId,'source','Groceries','Milk')
    const edited={...item,name:'Green tea'},operationId=crypto.randomUUID()
    await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:item.id,item:edited,base:item,
      localListId:'source',remoteListId,expectedVersion:1})
    const rpc=vi.fn()
    expect(await db.canRefreshAccountListOrigins(accountId,['source'])).toBe(false)
    await enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,'Groceries'),false,[edited],server(rpc))
    const [queued]=await db.readAccountCompletionRequests(accountId)
    expect(queued.v2?.saved.identity.marker).toBe(origin.marker)
    expect(queued.v2?.saved.payload.item_dependencies).toEqual({[remoteListId]:{[item.id]:[operationId]}})
    expect(queued.v2?.saved.payload.expected).toMatchObject({source:{items:{[item.id]:{name:edited.name,version:2}}}})
    expect(rpc).not.toHaveBeenCalled()
  }finally{await db.close()}
})

it.each(['offline','different-remote','unavailable'] as const)('keeps unproved origin in review-only after %s',async scenario=>{
  const db=createStorage('origin-review-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {remoteListId,item,origin,metadata}=await list(db,accountId,'source','Groceries','Milk')
    await db.cacheAccountListMetadata(accountId,[{...metadata,name:'Renamed',revision:2}])
    const rpc=vi.fn().mockResolvedValue(scenario==='unavailable'?{data:null,error:{code:'42501'}}:
      {data:wire(fresh(origin,{...origin.snapshot,name:'Changed again',revision:3})),error:null})
    await enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,'Renamed'),false,[item],
      scenario==='offline'?undefined:server(rpc))
    const [queued]=await db.readAccountCompletionRequests(accountId)
    expect(queued.reviewOnly).toBe(true)
    expect(queued.v2).toBeUndefined()
    expect((await db.readAccountListOrigin(accountId,'source'))?.marker).toBe(origin.marker)
  }finally{await db.close()}
})

it('does not replace the origin or queue an outdated confirmation when an edit races the capture',async()=>{
  const db=createStorage('origin-race-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {remoteListId,item,origin}=await list(db,accountId,'source','Groceries','Milk')
    const operationId=crypto.randomUUID(),edited={...item,name:'Green tea'}
    const rpc=vi.fn().mockImplementationOnce(async()=>{
      await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:item.id,item:edited,base:item,
        localListId:'source',remoteListId,expectedVersion:1})
      return {data:wire(fresh(origin)),error:null}
    })
    await expect(enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,'Groceries'),false,[item],server(rpc))).rejects.toThrow('Список изменился')
    expect((await db.readAccountListOrigin(accountId,'source'))?.marker).toBe(origin.marker)
    expect(await db.readAccountPending(accountId)).toMatchObject([{operationId,item:edited}])
    expect(await db.readAccountCompletionRequests(accountId)).toEqual([])
  }finally{await db.close()}
})

it.each([true,false])('captures both merge origins atomically; target matches: %s',async matches=>{
  const db=createStorage('origin-merge-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const source=await list(db,accountId,'source','Groceries','Milk')
    const target=await list(db,accountId,'target','Other','Tea')
    await db.cacheAccountListMetadata(accountId,[{...source.metadata,name:'Renamed',revision:2},target.metadata])
    const left=fresh(source.origin,{...source.origin.snapshot,name:'Renamed',revision:2})
    const right=fresh(target.origin,matches?target.origin.snapshot:{...target.origin.snapshot,revision:2})
    const rpc=vi.fn().mockResolvedValue({data:{source:wire(left),target:wire(right)},error:null})
    const snapshot=await db.readLocalListMerge(accountId,'source','target')
    await enqueueCandidateMerge(db,accountId,snapshot,new Map(),crypto.randomUUID(),server(rpc))
    const [queued]=await db.readQueuedListMerges(accountId)
    expect(rpc.mock.calls).toEqual([['capture_e4_merge_origins_v2',{p_source:source.remoteListId,p_target:target.remoteListId}]])
    expect((await db.readAccountListOrigin(accountId,'source'))?.marker).toBe(matches?left.marker:source.origin.marker)
    expect((await db.readAccountListOrigin(accountId,'target'))?.marker).toBe(matches?right.marker:target.origin.marker)
    if(matches){
      expect(queued.v2?.saved.identity.marker).toBe(left.marker)
      expect(queued.v2?.saved.payload.target).toEqual({list_id:target.remoteListId,marker:right.marker})
      expect(await db.canRefreshAccountListOrigins(accountId,['target'])).toBe(false)
    }else{
      expect(queued.v2).toBeUndefined()
      expect(queued.reviewOnly).toBe(true)
    }
  }finally{await db.close()}
})

it('refreshes an unused chain after its ordinary receipt even before list-feed metadata catches up',async()=>{
  const db=createStorage('origin-ack-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {remoteListId,item,origin}=await list(db,accountId,'source','Groceries','Milk')
    const edited={...item,name:'Green tea'},operationId=crypto.randomUUID()
    await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:item.id,item:edited,base:item,
      localListId:'source',remoteListId,expectedVersion:1})
    await db.claimAccountPending(accountId,operationId)
    await db.commitAccountReceipt(accountId,operationId,remoteListId,item.id,2,2)
    expect(await db.readAccountPending(accountId)).toEqual([])
    expect((await db.readAccountListMappings(accountId))[0]).toMatchObject({
      cloudRevision:1,originSteps:[{operationId,listRevision:2,afterVersion:2}]})
    const next=fresh(origin,{...origin.snapshot,revision:2,items:[{...origin.snapshot.items[0],name:edited.name,version:2}]})
    const rpc=vi.fn().mockResolvedValue({data:wire(next),error:null})
    await primeListIntentOrigin(db,accountId,'source',server(rpc))
    expect(rpc).not.toHaveBeenCalled()
    await enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,'Groceries'),false,[edited],server(rpc))
    const [queued]=await db.readAccountCompletionRequests(accountId)
    expect(queued.v2?.saved.identity.marker).toBe(next.marker)
    expect(queued.v2?.saved.payload.item_dependencies).toEqual({})
    expect((await db.readAccountListMappings(accountId))[0]).toMatchObject({cloudRevision:2,originSteps:[]})
  }finally{await db.close()}
})

it('rejects a delayed older capture and preserves the newer marker for the same snapshot',async()=>{
  const db=createStorage('origin-delayed-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {origin}=await list(db,accountId,'source','Groceries','Milk')
    const next=fresh(origin)
    expect(await db.cacheAccountListOrigins(accountId,[next])).toBe(true)
    expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(false)
    expect(await db.readAccountListOrigin(accountId,'source')).toEqual(next)
  }finally{await db.close()}
})

it('does not refresh or enqueue after the account changes during capture',async()=>{
  const db=createStorage('origin-account-change-'+crypto.randomUUID()),accountId=crypto.randomUUID()
  try{
    const {origin,item,remoteListId}=await list(db,accountId,'source','Groceries','Milk')
    let active=true
    const rpc=vi.fn().mockImplementationOnce(async()=>{
      active=false
      return {data:wire(fresh(origin)),error:null}
    })
    await expect(enqueueCandidateCompletion(db,request(accountId,'source',remoteListId,'Groceries'),false,[item],
      {client:{rpc} as never,isActive:()=>active})).rejects.toThrow('Аккаунт изменился')
    expect(await db.readAccountListOrigin(accountId,'source')).toEqual(origin)
    expect(await db.readAccountCompletionRequests(accountId)).toEqual([])
  }finally{await db.close()}
})

it.each(['all_purchased','none_purchased','marked_only','archive_purchased','delete_list'] as const)(
  'prepares a promoted offline draft after restart from its original child receipts (%s)',async mode=>{
  const accountId=crypto.randomUUID(),id=crypto.randomUUID(),remoteListId=crypto.randomUUID()
  const dbName='promoted-intent-'+crypto.randomUUID()
  let db=createStorage(dbName)
  try {
    const draft={id,name:'53 Б',kind:'permanent' as const,symbol:'🛒',createdAt:100}
    await db.migrateLegacyGuestToProfile()
    await db.markGuestCutoverReady()
    await db.ensureVerifiedAccountProfile(accountId)
    await db.saveAccountDraftList(accountId,draft)
    const item={...createItem(id,'Молоко'),purchased:true}
    await db.writeDraftItem(accountId,item)
    const operationId=crypto.randomUUID()
    await db.queueAccountCompletion({accountId,operationId,localListId:id,remoteListId:id,name:draft.name,
      mode,confirmedMarked:true,confirmedItemIds:[item.id],createdAt:Date.now()},true,'review',[item])
    const [before]=await db.readAccountDraftLists(accountId)
    const claimed=(await db.claimAccountDraft(before,true))!
    const remote={id:remoteListId,ownerId:accountId,name:draft.name,kind:draft.kind,
      symbol:claimed.symbol,position:0,revision:0,sortMode:'recent' as const,sortRevision:0}
    const {name,kind,symbol}=remote
    const receipt={operationId:claimed.operationId,conflictOperationId:null,outcome:'created' as const,
      incoming:{name,kind,symbol},candidate:{id:remoteListId,name,kind,symbol,revision:0},metadata:remote}
    expect(await db.recordAccountDraftCreationReceipt(claimed,receipt)).toBe(true)
    const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
      snapshot:{name,kind,symbol,revision:0,items:[]}}
    await db.promoteAccountDraft(claimed,remote,receipt,()=>true,origin)
    const [child]=await db.readAccountPending(accountId)
    const key={accountId,localListId:id,remoteListId,operationId,kind:'completion' as const}
    expect(await db.preparePromotedAccountCompletion(key,()=>true)).toBeUndefined()
    await db.close()
    db=createStorage(dbName)
    expect(await db.readAccountCompletionRequests(accountId)).toMatchObject([{operationId, draftProof:{creation:receipt,
      marker:origin.marker,children:[{itemId:item.id,operationId:child.operationId}]}}])
    await db.claimAccountPending(accountId,child.operationId)
    await db.commitAccountReceipt(accountId,child.operationId,remoteListId,item.id,1,1)
    expect(await db.preparePromotedAccountCompletion(key,()=>false)).toBeUndefined()
    const result=await db.preparePromotedAccountCompletion(key,()=>true)
    expect(result).toMatchObject({delivery:'unsent',saved:{identity:{nonce:operationId,marker:origin.marker},
      payload:{mode,item_dependencies:{[remoteListId]:{[item.id]:[child.operationId]}},
        expected:{source:{items:{[item.id]:{name:item.name,purchased:true,version:1}}}}}}})
    expect(await db.preparePromotedAccountCompletion(key,()=>true)).toBeUndefined()
    expect(await db.readAccountItems(accountId)).toEqual([item])
  } finally { await db.close() }
})
