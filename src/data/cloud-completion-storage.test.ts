import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { createStorage, type CloudCompletionIntent } from './storage'
import { createItem } from '../domain/shopping'
import { createListIntentWorker } from './list-intent-worker'
import { retainLateCloudListChange } from './e4-cloud-list-operations'
import { vi } from 'vitest'
import { makeSavedListIntent, type ListOrigin } from './list-intent-origin'

const accountId = 'account-a'
const remoteListId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const operationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
function intent(itemId: string): CloudCompletionIntent {
  return { accountId, localListId: 'groceries', remoteListId, operationId,
    expectedRevision: 1, mode: 'marked_only', itemIds: [itemId], createdAt: 100 }
}
describe('durable E4 completion IndexedDB v11', () => {
  it('persists an intent across restart, fences edits, and atomically reconciles after receipt', async () => {
    const name = 'completion-' + crypto.randomUUID()
    const first = createStorage(name)
    const item = createItem('groceries', 'Молоко')
    await first.bindAccountList(accountId, 'groceries', remoteListId)
    await first.saveAccountItem(accountId, item)
    const saved = intent(item.id)
    await first.beginAccountCompletion(saved)
    await first.close()
    const second = createStorage(name)
    expect(await second.readAccountCompletions(accountId)).toEqual([saved])
    await expect(second.saveAccountEdit(accountId, {
      kind: 'cloud-update', operationId: crypto.randomUUID(), itemId: item.id,
      localListId: 'groceries', remoteListId, expectedVersion: 1, item: { ...item, purchased: true },
    })).rejects.toThrow('Completion pending')
    await expect(second.enqueueAccountPending(accountId, {
      kind: 'upsert', operationId: crypto.randomUUID(), item,
    })).rejects.toThrow('Completion pending')
    await expect(second.saveAccountItem(accountId, { ...item, purchased: true }))
      .rejects.toThrow('Completion pending')
    await expect(second.removeAccountItem(accountId, item.id))
      .rejects.toThrow('Completion pending')
    await expect(second.importRemoteOnlyBatch(accountId, remoteListId, [{
      item: { ...item, id: crypto.randomUUID() }, version: 1,
    }])).rejects.toThrow('Completion pending')
    await expect(second.applyReviewedRemoteDeletions(accountId, remoteListId, [{
      item, expectedLocalVersion: 1, serverDeletedVersion: 2,
    }])).rejects.toThrow('Completion pending')
    await expect(second.commitAccountCompletion({ ...saved, expectedRevision: 9 }, 3, [{ id: item.id, version: 2 }])).rejects.toThrow()
    expect(await second.readAccountItems(accountId)).toEqual([item])
    await second.commitAccountCompletion(saved, 3, [{ id: item.id, version: 2 }])
    expect(await second.readAccountItems(accountId)).toEqual([])
    expect(await second.readAccountCompletions(accountId)).toEqual([])
    expect((await second.readAccountItemVersions(accountId)).find(row => row.itemId === item.id)?.version).toBe(2)
    await second.close()
  })
  it('refuses to create an intent while writes are queued', async () => {
    const db = createStorage('completion-queued-' + crypto.randomUUID())
    const item = createItem('groceries', 'Хлеб')
    await db.bindAccountList(accountId, 'groceries', remoteListId)
    await db.saveAccountItem(accountId, item)
    await db.enqueueAccountPending(accountId, { kind: 'upsert', operationId: crypto.randomUUID(), item })
    await expect(db.beginAccountCompletion(intent(item.id))).rejects.toThrow('Unsent operations')
    expect(await db.readAccountCompletions(accountId)).toEqual([])
    await db.close()
  })
})

it('keeps requests for different lists across restart and clears only the confirmed request', async () => {
  const name = 'completion-request-' + crypto.randomUUID()
  const db = createStorage(name)
  const item = createItem('groceries', 'Молоко')
  const saved = intent(item.id)
  const secondRemote = crypto.randomUUID()
  const firstRequest = {
    accountId, localListId: 'groceries', remoteListId, operationId, mode: 'marked_only' as const, name: 'Продукты', createdAt: 100,
  }
  const secondRequest = {
    ...firstRequest, localListId: 'household', remoteListId: secondRemote, operationId: crypto.randomUUID(), createdAt: 101,
  }
  await db.bindAccountList(accountId, 'groceries', remoteListId)
  await db.bindAccountList(accountId, 'household', secondRemote)
  await db.saveAccountItem(accountId, item)
  await db.queueAccountCompletion(firstRequest)
  await db.queueAccountCompletion(secondRequest)
  await expect(db.queueAccountCompletion(firstRequest)).rejects.toThrow()
  await expect(db.saveAccountItemsToSync(accountId, [createItem('groceries', 'Хлеб')])).rejects.toThrow('Completion pending')
  await db.close()
  const reopened = createStorage(name)
  expect(await reopened.readAccountCompletionRequests(accountId)).toEqual([firstRequest, secondRequest])
  expect(await reopened.readAccountCompletionRequests('account-b')).toEqual([])
  await reopened.beginAccountCompletion(saved, true)
  expect(await reopened.cancelUnsentAccountCompletion(firstRequest)).toBe(false)
  await reopened.commitAccountCompletion(saved, 3, [{ id: item.id, version: 2 }])
  expect(await reopened.readAccountCompletionRequests(accountId)).toEqual([secondRequest])
  expect(await reopened.hasAccountSyncWork(accountId)).toBe(true)
  expect(await reopened.cancelUnsentAccountCompletion(secondRequest)).toBe(true)
  expect(await reopened.hasAccountSyncWork(accountId)).toBe(false)
  await reopened.close()
})

it('recovers a partial archive intent after restart and preserves unmarked account items', async () => {
  const name = 'partial-archive-' + crypto.randomUUID()
  const first = createStorage(name)
  const marked = { ...createItem('groceries', 'Сыр'), purchased: true }
  const unmarked = createItem('groceries', 'Молоко')
  await first.bindAccountList(accountId, 'groceries', remoteListId)
  await first.saveAccountItem(accountId, marked)
  await first.saveAccountItem(accountId, unmarked)
  const saved: CloudCompletionIntent = { ...intent(marked.id), mode: 'archive_purchased' }
  const request = {
    operationId, accountId, localListId: 'groceries', remoteListId, mode: saved.mode, name: 'Продукты',
    createdAt: 100, confirmedItemIds: [marked.id],
  }
  await expect(first.queueAccountCompletion({ ...request, confirmedItemIds: [unmarked.id] })).rejects.toThrow('Список изменился')
  await first.queueAccountCompletion(request)
  await first.beginAccountCompletion(saved, true)
  await first.close()
  const reopened = createStorage(name)
  expect(await reopened.readAccountCompletions(accountId)).toEqual([saved])
  await expect(reopened.commitAccountCompletion(saved, 2, [{ id: unmarked.id, version: 2 }])).rejects.toThrow('Invalid confirmed')
  await reopened.commitAccountCompletion(saved, 2, [{ id: marked.id, version: 2 }])
  expect(await reopened.readAccountItems(accountId)).toEqual([unmarked])
  expect(await reopened.readAccountCompletions(accountId)).toEqual([])
  expect(await reopened.readAccountCompletionRequests(accountId)).toEqual([])
  expect(await reopened.readAccountListMappings(accountId)).toHaveLength(1)
  await reopened.close()
})

it('projects pending purchases across restart, then replaces the provisional entry with one confirmed archive entry', async () => {
  const name = 'local-archive-' + crypto.randomUUID()
  const db = createStorage(name)
  const marked = { ...createItem('groceries', 'Сыр'), purchased: true, quantity: 2, unit: 'кг' }
  const unmarked = createItem('groceries', 'Молоко')
  const request = { ...intent(marked.id), mode: 'archive_purchased' as const, name: 'Продукты', confirmedItemIds: [marked.id] }
  await db.bindAccountList(accountId, 'groceries', remoteListId)
  await db.saveAccountItem(accountId, marked)
  await db.saveAccountItem(accountId, unmarked)
  await db.queueAccountCompletion(request, true)
  await db.close()

  const reopened = createStorage(name)
  expect((await reopened.readLocalCompletionView(accountId)).operations).toEqual([
    { localListId: 'groceries', mode: 'archive_purchased', hiddenItemIds: [marked.id] },
  ])
  const provisional = (await reopened.readLocalCompletionView(accountId)).snapshots!
  expect(provisional).toHaveLength(1)
  expect(provisional[0]).toMatchObject({ pending: true, items: [{ name: 'Сыр', quantity: 2, unit: 'кг' }] })
  expect((await reopened.readLocalCompletionView('other-account')).snapshots).toBeNull()
  expect(await reopened.readAccountItems(accountId)).toEqual(expect.arrayContaining([marked, unmarked]))
  const saved = { ...intent(marked.id), mode: request.mode }
  await reopened.beginAccountCompletion(saved, true)
  const archiveId = crypto.randomUUID()
  await reopened.commitAccountCompletion(saved, 2, [{ id: marked.id, version: 2 }], { archiveId, kind: 'oneoff' })
  expect(await reopened.readAccountItems(accountId)).toEqual([unmarked])
  const confirmed = await reopened.readLocalCompletionView(accountId)
  expect(confirmed.operations).toEqual([])
  expect(confirmed.snapshots).toHaveLength(1)
  expect(confirmed.snapshots![0]).toMatchObject({ id: archiveId, operationId })
  expect(confirmed.snapshots![0].pending).toBeUndefined()
  await expect(reopened.commitAccountCompletion(saved, 2, [{ id: marked.id, version: 2 }], { archiveId, kind: 'oneoff' })).rejects.toThrow()
  expect((await reopened.readLocalCompletionView(accountId)).snapshots).toHaveLength(1)
  await reopened.close()
})

it('does not create an archive placeholder for deletion and restores the list projection on a rejected request', async () => {
  const db = createStorage('local-removal-' + crypto.randomUUID())
  const item = createItem('groceries', 'Хлеб')
  await db.bindAccountList(accountId, 'groceries', remoteListId)
  await db.saveAccountItem(accountId, item)
  const { expectedRevision: _revision, itemIds: _items, ...base } = intent(item.id)
  const request = { ...base, mode: 'delete_list' as const, name: 'Продукты', confirmedMarked: false }
  await db.queueAccountCompletion(request, true)
  const pending = await db.readLocalCompletionView(accountId)
  expect(pending.snapshots).toBeNull()
  expect(pending.operations).toEqual([{ localListId: 'groceries', mode: 'delete_list', hiddenItemIds: [item.id] }])

  const saved = { ...intent(item.id), mode: request.mode }
  await db.beginAccountCompletion(saved, true)
  await db.discardRejectedCompletion(saved)
  expect((await db.readLocalCompletionView(accountId)).operations).toEqual([])
  expect(await db.readAccountItems(accountId)).toEqual([item])
  await db.close()
})

it('persists local metadata edits in order and keeps the replay revision when the server response is lost', async () => {
  const name = 'local-list-changes-' + crypto.randomUUID()
  const first = createStorage(name)
  const secondId = crypto.randomUUID()
  const firstList = { id: remoteListId, ownerId: accountId, name: 'Продукты', kind: 'permanent' as const, position: 0, revision: 1 }
  const secondList = { ...firstList, id: secondId, position: 1, name: 'Дом' }
  await first.bindAccountList(accountId, 'groceries', remoteListId)
  await first.bindAccountList(accountId, 'other', secondId)
  await first.cacheAccountListMetadata(accountId, [firstList, secondList])
  await first.queueLocalListChange(accountId, 'groceries', 'rename', 'Поездка')
  await first.queueLocalListChange(accountId, 'groceries', 'kind', 'oneoff')
  await first.queueLocalListChange(accountId, 'groceries', 'reorder', 'other')
  const firstChange = (await first.readLocalListChanges(accountId))[0]
  await first.prepareLocalListChange(accountId, firstChange, firstList)
  await first.close()

  const reopened = createStorage(name)
  expect(await reopened.hasAccountSyncWork(accountId)).toBe(true)
  expect(await reopened.hasAccountSyncWork('other-account')).toBe(false)
  expect(await reopened.readLocalListMappings(accountId)).toMatchObject([
    { localListId: 'groceries', metadata: { name: 'Поездка', kind: 'oneoff', position: 1 } },
    { localListId: 'other', metadata: { name: 'Дом', position: 0 } },
  ])
  const recovered = await reopened.readLocalListChanges(accountId)
  expect(recovered.map(row => row.change.action)).toEqual(['rename', 'kind', 'reorder'])
  expect(await reopened.prepareLocalListChange(accountId, recovered[0], { ...firstList, revision: 2 })).toEqual(firstList)
  await reopened.finishLocalListChange(accountId, recovered[0])
  expect((await reopened.readLocalListChanges(accountId)).map(row => row.change.action)).toEqual(['kind', 'reorder'])
  await reopened.close()
})

it('persists a v2 completion in the existing request, atomically fences cancellation/claim and rejects late replies',async()=>{
  const name='completion-v2-'+crypto.randomUUID(), accountId=crypto.randomUUID()
  const db=createStorage(name), localListId='groceries', remoteListId=crypto.randomUUID(), operationId=crypto.randomUUID()
  const item={...createItem(localListId,'Milk'),purchased:true}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:2}])
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:2,items:[{id:item.id,version:1,name:item.name,purchased:true,
      quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}]}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  const saved=await makeSavedListIntent(origin,operationId,'all_purchased')
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await expect(db.queueAccountCompletion(request,false,await makeSavedListIntent({...origin,snapshot:{...origin.snapshot,name:'Changed'}},operationId,'all_purchased'))).rejects.toThrow()
  await db.queueAccountCompletion(request,false,saved)
  await expect(db.saveAccountItem(accountId,{...item,name:'Changed'})).rejects.toThrow('Completion pending')
  await expect(db.removeAccountItem(accountId,item.id)).rejects.toThrow('Completion pending')
  await expect(db.enqueueAccountPending(accountId,{kind:'upsert',operationId:crypto.randomUUID(),item})).rejects.toThrow('Completion pending')
  await expect(db.importRemoteOnlyBatch(accountId,remoteListId,[{item:createItem(localListId,'Other'),version:1}])).rejects.toThrow('Completion pending')
  await expect(db.applyReviewedRemoteDeletions(accountId,remoteListId,[{item,expectedLocalVersion:1,serverDeletedVersion:2}])).rejects.toThrow('Completion pending')
  await expect(db.recordAccountItemVersion(accountId,remoteListId,item.id,2)).rejects.toThrow('V2 list intent pending')
  const otherList=crypto.randomUUID(),otherItem=createItem('other','Bread')
  await db.bindAccountList(accountId,'other',otherList)
  await db.saveAccountItem(accountId,otherItem)
  await db.removeAccountItem(accountId,otherItem.id)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Stale',kind:'oneoff',position:0,revision:1}],{partial:true})
  expect((await db.readAccountListMappings(accountId)).find(row=>row.remoteListId===remoteListId)?.metadata?.name).toBe('Groceries')
  expect(await db.cacheAccountListOrigins(accountId,[{...origin,marker:crypto.randomUUID()}])).toBe(false)
  await db.close()
  const reopened=createStorage(name)
  expect(await reopened.readAccountListOrigin(accountId,localListId)).toEqual(origin)
  expect((await reopened.readAccountCompletionRequests(accountId))[0].v2).toMatchObject({delivery:'unsent',generation:0,saved})
  expect(await reopened.readAccountCompletionRequests(crypto.randomUUID())).toEqual([])
  await expect(reopened.beginAccountCompletion({...request,expectedRevision:2,itemIds:[item.id]},true)).rejects.toThrow('legacy completion')
  const claimed=await reopened.transitionListIntent(key,0,{kind:'stage',action:'apply'})
  expect(claimed).toMatchObject({kind:'saved',state:{delivery:'claimed',generation:1}})
  expect(await reopened.cancelUnsentAccountCompletion(request)).toBe(false)
  expect(await reopened.transitionListIntent(key,0,{kind:'cancel-unsent'})).toEqual({kind:'stale'})
  await reopened.close()
  const again=createStorage(name)
  expect((await again.readAccountCompletionRequests(accountId))[0].v2?.command).toEqual({action:'apply'})
  const cancelling=await again.transitionListIntent(key,1,{kind:'stage',action:'cancel'})
  expect(cancelling).toMatchObject({kind:'saved',state:{generation:2,command:{action:'cancel'}}})
  const terminalAt=new Date().toISOString(),receipt={operationId:saved.identity.operationId,state:'cancelled' as const,effects:0,
    terminalAt,objects:[],lists:[],conflicts:[],decisions:[]}
  expect(await again.transitionListIntent(key,1,{kind:'record',receipt,source:'apply'})).toEqual({kind:'stale'})
  expect(await again.transitionListIntent(key,2,{kind:'record',receipt,source:'cancel'})).toEqual({kind:'cancelled'})
  expect(await again.readAccountCompletionRequests(accountId)).toEqual([])
  expect(await again.readAccountItems(accountId)).toEqual([item])
  await again.close()
})

it('applies exact partial tombstones atomically, retaining disputed items and the parent lock across restart',async()=>{
  const name='completion-v2-partial-'+crypto.randomUUID(),accountId=crypto.randomUUID()
  const db=createStorage(name),localListId='groceries',remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const milk={...createItem(localListId,'Milk'),purchased:true},tea={...createItem(localListId,'Tea'),purchased:true}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:2}])
  for(const item of [milk,tea]){
    await db.saveAccountItem(accountId,item)
    await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  }
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:2,items:[milk,tea].map(item=>({id:item.id,version:1,
      name:item.name,purchased:true,quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}))}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  const saved=await makeSavedListIntent(origin,operationId,'all_purchased')
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,true,saved)
  await db.transitionListIntent(key,0,{kind:'stage',action:'apply'})
  const result={item_id:milk.id,list_id:remoteListId,base_version:1,final_version:2,outcome:'archived',provenance:'applied',
    base_snapshot:{name:milk.name,version:1,purchased:true,quantity:null,unit:null},
    final_snapshot:{name:milk.name,version:2,purchased:true,quantity:null,unit:null,deleted:true},
    archive_id:crypto.randomUUID(),archive_ordinal:0,destination_list_id:null,destination_item_id:null}
  const receipt={operationId:saved.identity.operationId,state:'partial' as const,effects:1,terminalAt:null,
    objects:[result],lists:[],conflicts:[],decisions:[]}
  const archives=[{ownerId:accountId,snapshot:{id:result.archive_id,sourceListId:remoteListId,sourceListName:'Groceries',
    operationId:saved.identity.operationId,completedAt:new Date().toISOString(),items:[{ordinal:0,name:'Milk',quantity:null,unit:null}]},
    sources:[{ordinal:0,itemId:milk.id}]}]
  await expect(db.transitionListIntent(key,1,{kind:'record',source:'apply',receipt})).rejects.toThrow('Архивная квитанция')
  await expect(db.transitionListIntent(key,1,{kind:'record',source:'apply',archives,receipt:{...receipt,objects:[{
    ...result,final_snapshot:{...result.final_snapshot,deleted:false}}]}})).rejects.toThrow('Unconfirmed receipt tombstone')
  expect(await db.readAccountItems(accountId)).toHaveLength(2)
  expect((await db.readAccountCompletionRequests(accountId))[0].v2?.generation).toBe(1)
  expect(await db.transitionListIntent(key,1,{kind:'record',source:'apply',receipt,archives})).toMatchObject({kind:'saved',state:{generation:2}})
  await db.close()
  const again=createStorage(name)
  expect(await again.readAccountItems(accountId)).toEqual([tea])
  expect((await again.readAccountItemVersions(accountId)).find(v=>v.itemId===milk.id)?.version).toBe(2)
  expect((await again.readLocalCompletionView(accountId)).snapshots?.filter(x=>x.pending).flatMap(x=>x.items.map(i=>i.name))).toEqual(['Tea'])
  expect(await again.readAccountArchive(accountId)).toEqual([archives[0].snapshot])
  expect(await again.transitionListIntent(key,2,{kind:'record',source:'inspect',receipt,archives})).toMatchObject({kind:'saved',state:{generation:3}})
  await expect(again.transitionListIntent(key,3,{kind:'record',source:'inspect',receipt:{...receipt,objects:[]}})).rejects.toThrow()
  expect(await again.readAccountItems(accountId)).toEqual([tea])
  expect(await again.hasAccountSyncWork(accountId)).toBe(true)
  await expect(again.saveAccountItemsToSync(accountId,[createItem(localListId,'Bread')])).rejects.toThrow('Completion pending')
  expect(await again.cancelUnsentAccountCompletion(request)).toBe(false)
  await again.close()
})

it('retains the original marker and confirmed add/update/delete dependencies across restart',async()=>{
  const name='origin-chain-'+crypto.randomUUID(),accountId=crypto.randomUUID(),db=createStorage(name)
  const localListId='groceries',remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const milk=createItem(localListId,'Milk'),tea=createItem(localListId,'Tea'),bread=createItem(localListId,'Bread')
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:2}])
  for(const item of [milk,tea]){
    await db.saveAccountItem(accountId,item)
    await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  }
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:2,items:[milk,tea].map(item=>({id:item.id,version:1,
      name:item.name,purchased:false,quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}))}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  const mark=crypto.randomUUID(),add=crypto.randomUUID(),remove=crypto.randomUUID()
  await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId:mark,localListId,remoteListId,itemId:milk.id,
    expectedVersion:1,item:{...milk,purchased:true}})
  await db.claimAccountPending(accountId,mark)
  await db.commitAccountReceipt(accountId,mark,remoteListId,milk.id,2,3)
  await db.saveAccountEdit(accountId,{kind:'cloud-add',operationId:add,localListId,remoteListId,itemId:bread.id,item:bread})
  await db.claimAccountPending(accountId,add)
  await db.commitAccountReceipt(accountId,add,remoteListId,bread.id,1,4)
  await db.saveAccountEdit(accountId,{kind:'cloud-delete',operationId:remove,localListId,remoteListId,itemId:tea.id,expectedVersion:1})
  await db.claimAccountPending(accountId,remove)
  await db.commitAccountReceipt(accountId,remove,remoteListId,tea.id,2,5)
  await db.close()
  const reopened=createStorage(name)
  const saved=await reopened.prepareSavedListIntent(accountId,localListId,operationId,'all_purchased')
  expect(saved.identity.marker).toBe(origin.marker)
  expect(saved.payload.item_dependencies).toEqual({[remoteListId]:{[milk.id]:[mark],[bread.id]:[add],[tea.id]:[remove]}})
  expect(saved.payload.expected).toEqual({source:{name:'Groceries',kind:'permanent',items:{
    [milk.id]:{version:2,name:'Milk',purchased:true,quantity:null,unit:null},
    [bread.id]:{version:1,name:'Bread',purchased:false,quantity:null,unit:null}}}})
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  await expect(reopened.queueAccountCompletion(request,false,{...saved,payload:{...saved.payload,item_dependencies:{}}})).rejects.toThrow()
  await reopened.queueAccountCompletion(request,false,saved)
  expect((await reopened.readAccountCompletionRequests(accountId))[0].v2?.saved).toEqual(saved)
  await reopened.close()
})

it('queues an intention with an unsent item edit, then permits first dispatch only after the same receipt is committed',async()=>{
  const name='pending-dependency-'+crypto.randomUUID(),accountId=crypto.randomUUID(),db=createStorage(name)
  const localListId='groceries',remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const item=createItem(localListId,'Milk'),edit=crypto.randomUUID()
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:1}])
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:1,items:[{id:item.id,version:1,name:item.name,purchased:false,
      quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}]}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId:edit,localListId,remoteListId,itemId:item.id,
    expectedVersion:1,item:{...item,purchased:true}})
  const saved=await db.prepareSavedListIntent(accountId,localListId,operationId,'all_purchased')
  expect(saved.payload.item_dependencies).toEqual({[remoteListId]:{[item.id]:[edit]}})
  expect(saved.payload.expected).toMatchObject({source:{items:{[item.id]:{version:2,purchased:true}}}})
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,false,saved)
  await expect(db.transitionListIntent(key,0,{kind:'stage',action:'apply'})).rejects.toThrow('Ожидается подтверждение')
  expect(await db.cancelUnsentAccountItemEdit(accountId,edit,item.id)).toBe('changed')
  expect(await db.requestAccountItemCancellation(accountId,edit,item.id)).toBe('changed')
  await db.close()
  const again=createStorage(name)
  expect((await again.readAccountCompletionRequests(accountId))[0].v2?.saved).toEqual(saved)
  await again.claimAccountPending(accountId,edit)
  await again.commitAccountReceipt(accountId,edit,remoteListId,item.id,2,2)
  expect(await again.transitionListIntent(key,0,{kind:'stage',action:'apply'})).toMatchObject({kind:'saved',state:{delivery:'claimed',saved}})
  await again.close()
})
it('keeps the original intention unsent when a dependency is rejected and reconciled to another value',async()=>{
  const accountId=crypto.randomUUID(),db=createStorage('failed-dependency-'+crypto.randomUUID())
  const localListId='groceries',remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID(),edit=crypto.randomUUID()
  const item=createItem(localListId,'Milk')
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:1}])
  await db.saveAccountItem(accountId,item);await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:1,items:[{id:item.id,version:1,name:item.name,purchased:false,
      quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}]}}
  await db.cacheAccountListOrigins(accountId,[origin])
  await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId:edit,localListId,remoteListId,itemId:item.id,
    expectedVersion:1,item:{...item,purchased:true}})
  const saved=await db.prepareSavedListIntent(accountId,localListId,operationId,'all_purchased')
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,false,saved)
  const operation=await db.claimAccountPending(accountId,edit)
  if(operation.kind!=='cloud-update')throw new Error('fixture')
  await db.reconcileRejectedEdit(accountId,operation,{serverVersion:2,serverItem:{...item,name:'Remote'}})
  await expect(db.transitionListIntent(key,0,{kind:'stage',action:'apply'})).rejects.toThrow('сверка')
  expect((await db.readAccountCompletionRequests(accountId))[0].v2).toMatchObject({delivery:'unsent',generation:0,saved})
  expect(await db.transitionListIntent(key,0,{kind:'cancel-unsent'})).toEqual({kind:'cancelled'})
  expect(await db.readAccountItems(accountId)).toMatchObject([{name:'Remote',purchased:false}])
  await db.close()
})

it('persists an offline intention without a marker, compares read-only and discards only on explicit action',async()=>{
  const name='no-origin-'+crypto.randomUUID(),accountId=crypto.randomUUID(),db=createStorage(name)
  const localListId='groceries',remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const item=createItem(localListId,'Milk')
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:1}])
  await db.saveAccountItem(accountId,item)
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'none_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,true,'review')
  await db.close()
  const again=createStorage(name)
  expect((await again.readAccountCompletionRequests(accountId))[0]).toMatchObject({reviewOnly:true,operationId})
  expect((await again.readAccountCompletionRequests(accountId))[0].v2).toBeUndefined()
  await expect(again.beginAccountCompletion({...request,expectedRevision:1,itemIds:[item.id]},true)).rejects.toThrow('legacy completion')
  await expect(again.saveAccountItem(accountId,{...item,name:'Changed'})).rejects.toThrow('Completion pending')
  const rpc=vi.fn().mockResolvedValue({data:{position:'5',lists:[{id:remoteListId,owner_id:accountId,name:'Changed remotely',
    kind:'oneoff',position:0,revision:2}],items:[]},error:null})
  const worker=createListIntentWorker(again,{rpc} as never,accountId,()=>true)
  expect(await worker.advance(key)).toEqual({kind:'stale'})
  expect(rpc).not.toHaveBeenCalled()
  const review=await worker.reviewUnsent(key)
  expect(review).toMatchObject({local:{reason:'missing-origin',mode:'none_purchased',source:{name:'Groceries',kind:'permanent',
    items:[[item.id,'Milk',false,null,null]]}},serverPosition:'5',
    server:[{entity:'list',metadata:{name:'Changed remotely',kind:'oneoff'}}]})
  expect(await again.readAccountItems(accountId)).toEqual([item])
  expect(await again.readAccountFeedPosition(accountId)).toBeUndefined()
  expect(await again.readAccountListOrigin(accountId,localListId)).toBeUndefined()
  expect(await worker.discardReviewedUnsent(key,1)).toBe(false)
  expect(await worker.discardReviewedUnsent(key,0)).toBe(true)
  expect(await again.readAccountCompletionRequests(accountId)).toEqual([])
  expect(await again.readAccountItems(accountId)).toEqual([item])
  expect(rpc.mock.calls.map(([method])=>method)).toEqual(['snapshot_e4_account_changes'])
  await again.close()
})

it('retains a late list type change with proven deletion and blocks legacy resend after restart',async()=>{
  const name='late-list-type-'+crypto.randomUUID(),accountId=crypto.randomUUID(),db=createStorage(name)
  const localListId='groceries',remoteListId=crypto.randomUUID(),other=crypto.randomUUID()
  const metadata={id:remoteListId,ownerId:accountId,name:'Groceries',kind:'oneoff' as const,position:0,revision:1}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.bindAccountList(accountId,'other',other)
  await db.cacheAccountListMetadata(accountId,[metadata,{...metadata,id:other,name:'Other',position:1}])
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{name:'Groceries',kind:'oneoff',revision:1,items:[]}}
  await db.cacheAccountListOrigins(accountId,[origin])
  await db.queueLocalListChange(accountId,localListId,'kind','permanent')
  await db.queueLocalListChange(accountId,'other','rename','Independent')
  const change=(await db.readLocalListChanges(accountId))[0]
  const rpc=vi.fn().mockResolvedValue({data:{status:'deleted',list_id:remoteListId,item_id:null,expired:false,
    revision:2,evidence_operation_id:crypto.randomUUID()},error:null})
  expect(await retainLateCloudListChange(db,{rpc} as never,accountId,change,()=>true)).toBe(true)
  await db.close()
  const again=createStorage(name)
  expect((await again.readLocalListChanges(accountId))[0]).toMatchObject({operationId:change.operationId,
    change:{action:'kind',kind:'permanent'},lateReview:{status:'deleted',version:2}})
  expect((await again.readSyncableLocalListChanges(accountId)).map(row=>row.localListId)).toEqual(['other'])
  await expect(again.prepareLocalListChange(accountId,change,metadata)).rejects.toThrow()
  await expect(again.finishLocalListChange(accountId,change)).rejects.toThrow()
  await expect(again.queueLocalListChange(accountId,localListId,'rename','Changed')).rejects.toThrow('сверка')
  expect(rpc.mock.calls).toEqual([['inspect_e4_removal_v2',{p_marker:origin.marker,p_list:remoteListId,p_item:null}]])
  await again.close()
})

it('compares a retained list type change with the proven merge recipient without rewriting either list',async()=>{
  const {createLateOperationReview}=await import('./late-operation-review')
  const accountId=crypto.randomUUID(),db=createStorage('late-review-'+crypto.randomUUID())
  const source=crypto.randomUUID(),dest=crypto.randomUUID(),marker=crypto.randomUUID()
  await db.bindAccountList(accountId,'source',source)
  await db.cacheAccountListMetadata(accountId,[{id:source,ownerId:accountId,name:'Source',kind:'oneoff',position:0,revision:1}])
  await db.cacheAccountListOrigins(accountId,[{ownerId:accountId,listId:source,marker,issuedAt:new Date().toISOString(),
    snapshot:{name:'Source',kind:'oneoff',revision:1,items:[]}}])
  await db.queueLocalListChange(accountId,'source','kind','permanent')
  const [change]=await db.readLocalListChanges(accountId)
  const proof={status:'merged',list_id:source,item_id:null,expired:false,revision:2,
    evidence_operation_id:crypto.randomUUID(),target_list_id:dest}
  const rpc=vi.fn(async(method:string)=>({data:method==='inspect_e4_removal_v2'?proof:{
    position:'5',lists:[{id:dest,owner_id:accountId,name:'Recipient',kind:'oneoff',position:0,revision:8}],items:[],
  },error:null}))
  await retainLateCloudListChange(db,{rpc} as never,accountId,change,()=>true)
  const review=createLateOperationReview(db,{rpc} as never,accountId,()=>true)
  await expect(review.list(change.operationId)).resolves.toMatchObject({
    original:{change:{change:{action:'kind',kind:'permanent'}}},list:null,
    destination:{list:{id:dest,name:'Recipient',kind:'oneoff'}}})
  expect(await db.readSyncableLocalListChanges(accountId)).toEqual([])
  expect(await db.readAccountListMappings(accountId)).toHaveLength(1)
  await db.close()
})
