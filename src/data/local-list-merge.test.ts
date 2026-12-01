import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { createListIntentWorker } from './list-intent-worker'
import { createStorage } from './storage'
import { createItem } from '../domain/shopping'
import { makeSavedListIntent, type ListOrigin } from './list-intent-origin'
import { applyCloudListMerge } from './cloud-list-merge'
import { ListMergeConflict } from '../domain/list-merge'

const accountId = 'account-a'
async function fixture(account = accountId) {
  const accountId=account
  const name = 'local-merge-' + crypto.randomUUID()
  const db = createStorage(name)
  const source = { id: crypto.randomUUID(), ownerId: accountId, name: 'Поездка', kind: 'oneoff' as const, position: 0, revision: 1 }
  const target = { ...source, id: crypto.randomUUID(), name: 'Дом', kind: 'permanent' as const, position: 1 }
  await db.bindAccountList(accountId, source.id, source.id)
  await db.bindAccountList(accountId, target.id, target.id)
  await db.cacheAccountListMetadata(accountId, [source, target])
  const sourceItem = createItem(source.id, 'Хлеб')
  const targetItem = createItem(target.id, 'Молоко')
  await db.saveAccountItem(accountId, sourceItem)
  await db.saveAccountItem(accountId, targetItem)
  const expected = await db.readLocalListMerge(accountId, source.id, target.id)
  const operationId = crypto.randomUUID()
  return { db, name, source, target, sourceItem, targetItem, expected, operationId }
}

it('persists a merge and replay revisions across restart, then replaces both cached snapshots atomically', async () => {
  const { db, name, source, target, sourceItem, targetItem, expected, operationId } = await fixture()
  await db.queueLocalListMerge(accountId, expected, new Map(), operationId)
  expect(await db.hasAccountSyncWork(accountId)).toBe(true)
  expect(await db.readQueuedListMerges('another-account')).toEqual([])
  await expect(db.saveAccountItemsToSync(accountId, [createItem(target.id, 'Чай')])).rejects.toThrow(/Объединение/)
  const [pending] = await db.readQueuedListMerges(accountId)
  expect(pending.result).toEqual(expect.arrayContaining([{ ...sourceItem, listId: target.id }, targetItem]))
  expect(await db.readAccountItems(accountId)).toEqual(expect.arrayContaining([sourceItem, targetItem]))
  const revisions = { sourceRevision: 2, targetRevision: 4 }
  await db.prepareQueuedListMerge(accountId, pending, revisions)
  await db.close()
  const reopened = createStorage(name)
  const [prepared] = await reopened.readQueuedListMerges(accountId)
  expect(prepared).toMatchObject({ operationId, revisions })
  expect(await reopened.prepareQueuedListMerge(accountId, prepared, { sourceRevision: 3, targetRevision: 5 }))
    .toMatchObject({ operationId, revisions })
  const moved = { ...sourceItem, id: crypto.randomUUID(), listId: target.id }
  const confirmed = [{ item: moved, version: 1 }, { item: targetItem, version: 3 }]
  await reopened.finishQueuedListMerge(accountId, prepared, confirmed)
  await reopened.finishQueuedListMerge(accountId, prepared, confirmed)
  expect(await reopened.readAccountItems(accountId)).toEqual(expect.arrayContaining([moved, targetItem]))
  expect(await reopened.readAccountItems(accountId)).toHaveLength(2)
  expect(await reopened.readAccountListMappings(accountId)).toMatchObject([{ localListId: target.id }])
  expect(await reopened.readAccountArchive(accountId)).toBeNull()
  expect(await reopened.hasAccountSyncWork(accountId)).toBe(false)
  await reopened.close()
})

it('keeps originals when a stale merge is rejected', async () => {
  const { db, expected, sourceItem, targetItem, operationId } = await fixture()
  await db.queueLocalListMerge(accountId, expected, new Map(), operationId)
  const [pending] = await db.readQueuedListMerges(accountId)
  await db.finishQueuedListMerge(accountId, pending)
  expect(await db.readAccountItems(accountId)).toEqual(expect.arrayContaining([sourceItem, targetItem]))
  expect(await db.readAccountListMappings(accountId)).toHaveLength(2)
  expect(await db.readQueuedListMerges(accountId)).toEqual([])
  await db.close()
})

it('v2 merge reuses the pendingMerge row and its two-list lock; unsent cancel restores the original projection',async()=>{
  const accountId=crypto.randomUUID(),name='v2-merge-'+crypto.randomUUID(),db=createStorage(name)
  const source={id:crypto.randomUUID(),ownerId:accountId,name:'Source',kind:'oneoff' as const,position:0,revision:1}
  const target={...source,id:crypto.randomUUID(),name:'Target',kind:'permanent' as const,position:1}
  await db.bindAccountList(accountId,source.id,source.id)
  await db.bindAccountList(accountId,target.id,target.id)
  await db.cacheAccountListMetadata(accountId,[source,target])
  const item=createItem(source.id,'Milk')
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,source.id,item.id,1)
  const origin=(row:typeof source|typeof target):ListOrigin=>({ownerId:accountId,listId:row.id,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:row.name,kind:row.kind,revision:row.revision,
      items:row.id===source.id?[{id:item.id,version:1,name:item.name,purchased:item.purchased,quantity:null,unit:null,
        createdAt:new Date(item.createdAt).toISOString()}]:[]}})
  const sourceOrigin=origin(source),targetOrigin=origin(target)
  expect(await db.cacheAccountListOrigins(accountId,[sourceOrigin,{...targetOrigin,snapshot:{...targetOrigin.snapshot,revision:99}}])).toBe(false)
  expect(await db.readAccountListOrigin(accountId,source.id)).toBeUndefined()
  expect(await db.cacheAccountListOrigins(accountId,[sourceOrigin,targetOrigin])).toBe(true)
  const operationId=crypto.randomUUID(),saved=await makeSavedListIntent(sourceOrigin,operationId,'merge',{target:targetOrigin,choices:{}})
  const expected=await db.readLocalListMerge(accountId,source.id,target.id)
  await db.queueLocalListMerge(accountId,expected,new Map(),operationId,saved)
  await db.close()
  const reopened=createStorage(name),[pending]=await reopened.readQueuedListMerges(accountId)
  expect(pending.v2).toMatchObject({saved,generation:0,delivery:'unsent'})
  await expect(reopened.saveAccountItemsToSync(accountId,[createItem(target.id,'Tea')])).rejects.toThrow(/Объединение/)
  await expect(reopened.saveAccountItem(accountId,createItem(target.id,'Tea'))).rejects.toThrow(/Объединение/)
  await expect(reopened.removeAccountItem(accountId,item.id)).rejects.toThrow(/Объединение/)
  await expect(reopened.applyReviewedRemoteDeletions(accountId,source.id,[{item,expectedLocalVersion:1,serverDeletedVersion:2}])).rejects.toThrow(/Объединение/)
  await expect(reopened.recordAccountItemVersion(accountId,source.id,item.id,2)).rejects.toThrow('V2 list intent pending')
  await expect(reopened.prepareQueuedListMerge(accountId,pending,{sourceRevision:1,targetRevision:1})).rejects.toThrow('legacy merge')
  await expect(reopened.finishQueuedListMerge(accountId,pending)).rejects.toThrow('legacy merge')
  const key={accountId,operationId,localListId:source.id,remoteListId:source.id,kind:'merge' as const}
  expect(await reopened.transitionListIntent(key,0,{kind:'cancel-unsent'})).toEqual({kind:'cancelled'})
  expect(await reopened.readQueuedListMerges(accountId)).toEqual([])
  expect(await reopened.readAccountItems(accountId)).toEqual([item])
  expect(await reopened.readAccountListMappings(accountId)).toHaveLength(2)
  await reopened.close()
})

it('commits both merge scopes and independent moved ID from the same authoritative snapshot',async()=>{
  const accountId=crypto.randomUUID(),db=createStorage('terminal-merge-'+crypto.randomUUID())
  const source={id:crypto.randomUUID(),ownerId:accountId,name:'Source',kind:'oneoff' as const,position:0,revision:1}
  const target={...source,id:crypto.randomUUID(),name:'Target',kind:'permanent' as const,position:1}
  for(const row of [source,target])await db.bindAccountList(accountId,row.id,row.id)
  await db.cacheAccountListMetadata(accountId,[source,target])
  const item=createItem(source.id,'Milk'),movedId=crypto.randomUUID()
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,source.id,item.id,1)
  const origin=(row:typeof source|typeof target):ListOrigin=>({ownerId:accountId,listId:row.id,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:row.name,kind:row.kind,revision:row.revision,
      items:row.id===source.id?[{id:item.id,version:1,name:item.name,purchased:item.purchased,quantity:null,unit:null,
        createdAt:new Date(item.createdAt).toISOString()}]:[]}})
  const so=origin(source),to=origin(target),operationId=crypto.randomUUID()
  expect(await db.cacheAccountListOrigins(accountId,[so,to])).toBe(true)
  const saved=await makeSavedListIntent(so,operationId,'merge',{target:to,choices:{}})
  await db.queueLocalListMerge(accountId,await db.readLocalListMerge(accountId,source.id,target.id),new Map(),operationId,saved)
  const key={accountId,operationId,localListId:source.id,remoteListId:source.id,kind:'merge' as const}
  const base={name:item.name,purchased:item.purchased,quantity:null,unit:null,version:1}
  const result={operation_id:saved.identity.operationId,state:'done',effects:2,terminal_at:new Date().toISOString(),
    objects:[{item_id:item.id,list_id:source.id,base_version:1,final_version:2,outcome:'moved',provenance:'applied',
      base_snapshot:base,final_snapshot:{...base,version:2,deleted:true},archive_id:null,archive_ordinal:null,
      destination_list_id:target.id,destination_item_id:movedId}],
    lists:[source,target].map(row=>({list_id:row.id,base_revision:1,final_revision:2,
      outcome:row.id===source.id?'merged':'preserved',provenance:'applied',target_list_id:row.id===source.id?target.id:null,
      final_snapshot:{available:true,deleted:row.id===source.id,revision:2,name:row.name,kind:row.kind,items:{}}})),
    conflicts:[],decisions:[]}
  const rpc=vi.fn().mockResolvedValueOnce({data:result,error:null}).mockResolvedValueOnce({data:{position:'4',
    lists:[{id:target.id,owner_id:accountId,name:target.name,kind:target.kind,position:1,revision:2}],
    items:[{id:movedId,list_id:target.id,name:item.name,purchased:item.purchased,quantity:null,unit:null,
      created_at:new Date(item.createdAt).toISOString(),version:1}]},error:null})
  const worker=createListIntentWorker(db,{rpc} as never,accountId,()=>true)
  await worker.advance(key)
  expect(await db.readAccountItems(accountId)).toEqual([item])
  expect(await worker.reconcile(key)).toBe(true)
  expect(await db.readQueuedListMerges(accountId)).toEqual([])
  expect(await db.readAccountItems(accountId)).toMatchObject([{id:movedId,listId:target.id,name:item.name}])
  expect(await db.readAccountFeedLists(accountId)).toMatchObject([{id:target.id}])
  expect((await db.readAccountItemVersions(accountId)).find(v=>v.itemId===item.id)?.version).toBe(2)
  await db.close()
})

it('waits for pending dependencies in both merge scopes before the original intention can be dispatched',async()=>{
  const accountId=crypto.randomUUID(),db=createStorage('merge-dependencies-'+crypto.randomUUID())
  const source={id:crypto.randomUUID(),ownerId:accountId,name:'Source',kind:'oneoff' as const,position:0,revision:1}
  const target={...source,id:crypto.randomUUID(),name:'Target',kind:'permanent' as const,position:1}
  for(const row of [source,target])await db.bindAccountList(accountId,row.id,row.id)
  await db.cacheAccountListMetadata(accountId,[source,target])
  const origin=(row:typeof source|typeof target):ListOrigin=>({ownerId:accountId,listId:row.id,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:row.name,kind:row.kind,revision:row.revision,items:[]}})
  const so=origin(source),to=origin(target)
  expect(await db.cacheAccountListOrigins(accountId,[so,to])).toBe(true)
  const operations=[source,target].map((row,i)=>({kind:'cloud-add' as const,operationId:crypto.randomUUID(),
    localListId:row.id,remoteListId:row.id,item:createItem(row.id,i?'Tea':'Milk')})).map(op=>({...op,itemId:op.item.id}))
  for(const op of operations)await db.saveAccountEdit(accountId,op)
  const operationId=crypto.randomUUID(),saved=await db.prepareSavedListIntent(accountId,source.id,operationId,'merge',
    {targetLocalListId:target.id,choices:new Map()})
  await db.queueLocalListMerge(accountId,await db.readLocalListMerge(accountId,source.id,target.id),new Map(),operationId,saved)
  const key={accountId,operationId,localListId:source.id,remoteListId:source.id,kind:'merge' as const}
  for(const op of operations){
    await expect(db.transitionListIntent(key,0,{kind:'stage',action:'apply'})).rejects.toThrow('Ожидается подтверждение')
    await db.claimAccountPending(accountId,op.operationId)
    await db.commitAccountReceipt(accountId,op.operationId,op.remoteListId,op.itemId,1,2)
  }
  expect(await db.transitionListIntent(key,0,{kind:'stage',action:'apply'})).toMatchObject({kind:'saved',state:{delivery:'claimed',saved}})
  await db.close()
})

it('preserves both offline merge snapshots without an origin and cannot send a legacy merge',async()=>{
  const {db,source,target,expected,operationId,sourceItem,targetItem}=await fixture()
  await db.queueLocalListMerge(accountId,expected,new Map(),operationId,'review')
  const [merge]=await db.readQueuedListMerges(accountId)
  const key={accountId,operationId,localListId:source.id,remoteListId:source.id,kind:'merge' as const}
  expect(merge.reviewOnly).toBe(true)
  await expect(db.prepareQueuedListMerge(accountId,merge,{sourceRevision:1,targetRevision:1})).rejects.toThrow('legacy merge')
  await expect(db.finishQueuedListMerge(accountId,merge)).rejects.toThrow('legacy merge')
  expect(await db.readUnsentListIntentReview(key)).toMatchObject({reason:'missing-origin',mode:'merge',
    source:{listId:source.id,items:[[sourceItem.id,sourceItem.name,false,null,null]]},
    target:{listId:target.id,items:[[targetItem.id,targetItem.name,false,null,null]]}})
  expect(await db.discardUnsentListIntentReview(key,0)).toBe(true)
  expect(await db.readQueuedListMerges(accountId)).toEqual([])
  expect(await db.readAccountItems(accountId)).toEqual(expect.arrayContaining([sourceItem,targetItem]))
  await db.close()
})


it('keeps an uncertain legacy merge across access/protocol rejection and restart, replaying the same prepared tuple', async () => {
  const {db,name,source,target,expected,operationId,sourceItem,targetItem}=await fixture()
  await db.queueLocalListMerge(accountId,expected,new Map(),operationId)
  const [pending]=await db.readQueuedListMerges(accountId)
  const prepared=await db.prepareQueuedListMerge(accountId,pending,{sourceRevision:2,targetRevision:4})
  expect(prepared).toBeDefined()
  const rpc=vi.fn().mockResolvedValueOnce({data:null,error:{code:'42501',message:'permission denied for function merge_e4_personal_lists'}})
    .mockResolvedValueOnce({data:null,error:{code:'55000',message:'Legacy operation cannot execute after protocol transition'}})
    .mockResolvedValueOnce({data:{operation_id:operationId,source_id:source.id,target_id:target.id},error:null})
  const invoke=(row:NonNullable<typeof prepared>)=>applyCloudListMerge({rpc} as never,{...row.expected,...row.revisions},
    row.source,row.target,new Map(row.choices),row.operationId)
  await expect(invoke(prepared!)).rejects.not.toBeInstanceOf(ListMergeConflict)
  await db.close()
  const reopened=createStorage(name)
  try {
    const [persisted]=await reopened.readQueuedListMerges(accountId)
    expect(persisted).toEqual(prepared)
    await expect(invoke(persisted)).rejects.not.toBeInstanceOf(ListMergeConflict)
    expect(await reopened.readQueuedListMerges(accountId)).toEqual([prepared])
    expect(await reopened.readAccountItems(accountId)).toEqual(expect.arrayContaining([sourceItem,targetItem]))
    await expect(reopened.saveAccountItemsToSync(accountId,[createItem(target.id,'Blocked')])).rejects.toThrow(/Объединение/)
    await invoke(persisted)
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1])
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[2])
    const moved={...sourceItem,id:crypto.randomUUID(),listId:target.id}
    await reopened.finishQueuedListMerge(accountId,persisted,[{item:moved,version:1},{item:targetItem,version:3}])
    expect(await reopened.hasAccountSyncWork(accountId)).toBe(false)
    expect(await reopened.readAccountItems(accountId)).toEqual(expect.arrayContaining([moved,targetItem]))
  }finally{await reopened.close()}
})

it('still recognizes an explicit legacy domain conflict rather than generic access denial', async()=>{
  const {db,source,target,expected,operationId}=await fixture()
  const rpc=vi.fn().mockResolvedValueOnce({data:null,error:{code:'40001',message:'List merge revision conflict'}})
    .mockResolvedValueOnce({data:null,error:{code:'42501',message:'Personal list unavailable'}})
  const snapshot={...expected,sourceRevision:2,targetRevision:4}
  const a={localListId:source.id,remoteListId:source.id},b={localListId:target.id,remoteListId:target.id}
  try {
    for(let i=0;i<2;i++)await expect(applyCloudListMerge({rpc} as never,snapshot,a,b,new Map(),operationId)).rejects.toBeInstanceOf(ListMergeConflict)
  }finally{await db.close()}
})

it('reads both saved legacy merge scopes and keeps the original prepared request',async()=>{
  const owner=crypto.randomUUID()
  const {db,source,target,expected,operationId,sourceItem,targetItem}=await fixture(owner)
  try {
    const key={accountId:owner,operationId,localListId:source.id,remoteListId:source.id,kind:'merge' as const}
    await db.queueLocalListMerge(owner,expected,new Map(),operationId)
    const [queued]=await db.readQueuedListMerges(owner)
    expect(await db.readLegacyListIntentReview(key)).toBeUndefined()
    const prepared=await db.prepareQueuedListMerge(owner,queued,{sourceRevision:2,targetRevision:4})
    expect((await db.readListSyncWork(owner))[0].legacyReview).toEqual(key)
    const rpc=vi.fn(async()=>({data:{position:'12',lists:[
      {id:target.id,owner_id:owner,name:'Дом',kind:'permanent',position:1,revision:5},
      {id:crypto.randomUUID(),owner_id:owner,name:'Отдельный',kind:'permanent',position:2,revision:1},
    ],items:[]},error:null}))
    const worker=createListIntentWorker(db,{rpc} as never,owner,()=>true)
    expect(await worker.reviewLegacy(key)).toMatchObject({local:{key,source:{listId:source.id,revision:2,itemIds:[sourceItem.id]},
      target:{listId:target.id,revision:4,itemIds:[targetItem.id]},merge:{choices:[]}},
      server:[{entity:'list',listId:target.id}]})
    expect(await db.readQueuedListMerges(owner)).toEqual([prepared])
    expect(await db.readAccountItems(owner)).toEqual(expect.arrayContaining([sourceItem,targetItem]))
    expect(rpc.mock.calls).toEqual([['snapshot_e4_account_changes',{p_account:owner}]])
  } finally { await db.close() }
})
