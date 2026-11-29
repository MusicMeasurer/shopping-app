import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { createStorage } from './storage'
import { createItem } from '../domain/shopping'
import { makeSavedListIntent, type ListOrigin } from './list-intent-origin'

const accountId = 'account-a'
async function fixture() {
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
