import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { openDB } from 'idb'
import { createStorage } from './storage'
import { parseRemovalEvidence } from './list-intent-origin'
import { createItem } from '../domain/shopping'

const remoteListId = '123e4567-e89b-42d3-a456-426614174000'
describe('IndexedDB v5 cloud edit migration', () => {
  it('upgrades v4 without losing account items or legacy operations', async () => {
    const name = 'v4-' + crypto.randomUUID()
    const item = createItem('groceries', 'Хлеб')
    const db = await openDB(name, 4, {
      upgrade(db) {
        db.createObjectStore('items', { keyPath: 'id' })
        db.createObjectStore('pendingOperations', { keyPath: 'operationId' })
        const ops = db.createObjectStore('accountOperations', { keyPath: 'key' })
        ops.createIndex('byAccount', 'accountId')
        const items = db.createObjectStore('accountItems', { keyPath: 'key' })
        items.createIndex('byAccount', 'accountId')
      },
    })
    const key = JSON.stringify(['a', item.id])
    await db.put('accountItems', { key, accountId: 'a', item })
    await db.put('accountOperations', {
      key: JSON.stringify(['a', 'legacy']), accountId: 'a',
      operation: { operationId: 'legacy', kind: 'upsert', item },
    })
    db.close()
    const upgraded = createStorage(name)
    expect(await upgraded.readAccountItems('a')).toEqual([item])
    expect(await upgraded.readAccountPending('a')).toHaveLength(1)
    expect(await upgraded.readAccountListMappings('a')).toEqual([])
    await upgraded.close()
  })
  it('persists item and queued operation atomically, scoped to the account', async () => {
    const name = 'atomic-' + crypto.randomUUID()
    const storage = createStorage(name)
    const item = createItem('groceries', 'Молоко')
    const operation = {
      kind: 'cloud-add' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id, item,
    }
    await expect(storage.saveAccountEdit('a', operation)).rejects.toThrow('Missing verified list mapping')
    expect(await storage.readAccountItems('a')).toEqual([])
    expect(await storage.readAccountPending('a')).toEqual([])
    await storage.bindAccountList('a', 'groceries', remoteListId)
    await storage.saveAccountEdit('a', operation)
    await storage.saveAccountEdit('a', operation)
    expect(await storage.readAccountItems('a')).toEqual([item])
    expect(await storage.readAccountPending('a')).toEqual([operation])
    expect(await storage.readAccountItems('b')).toEqual([])
    await expect(storage.bindAccountList('a', 'groceries', crypto.randomUUID())).rejects.toThrow('silently replaced')
    await storage.close()
  })
  it('rejects mismatched item identity and invalid version without writing', async () => {
    const storage = createStorage('invalid-' + crypto.randomUUID())
    const item = createItem('groceries', 'Соль')
    await storage.bindAccountList('a', 'groceries', remoteListId)
    const base = { kind: 'cloud-update' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id, item, expectedVersion: 1 }
    await expect(storage.saveAccountEdit('a', { ...base, itemId: crypto.randomUUID() })).rejects.toThrow('Invalid account edit operation')
    await expect(storage.saveAccountEdit('a', { ...base, expectedVersion: -1 })).rejects.toThrow('Invalid account edit operation')
    expect(await storage.readAccountItems('a')).toEqual([])
    expect(await storage.readAccountPending('a')).toEqual([])
    await storage.close()
  })
  it('refuses overlapping pending edits without changing local item or queue', async () => {
    const storage = createStorage('overlap-' + crypto.randomUUID())
    const item = createItem('groceries', 'Молоко')
    await storage.bindAccountList('a', 'groceries', remoteListId)
    const first = { kind: 'cloud-add' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id, item }
    await storage.saveAccountEdit('a', first)
    const second = { kind: 'cloud-update' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id,
      expectedVersion: 1, item: { ...item, name: 'Молоко 2' } }
    await expect(storage.saveAccountEdit('a', second)).rejects.toThrow('ещё синхронизируется')
    expect(await storage.readAccountPending('a')).toEqual([first])
    expect(await storage.readAccountItems('a')).toEqual([item])
    await storage.close()
  })
  it('persists confirmed server versions per account without regression', async () => {
    const storage = createStorage('versions-' + crypto.randomUUID())
    const itemId = crypto.randomUUID()
    await storage.recordAccountItemVersion('a', remoteListId, itemId, 3)
    await storage.recordAccountItemVersion('a', remoteListId, itemId, 3)
    await storage.recordAccountItemVersion('b', remoteListId, itemId, 1)
    await expect(storage.recordAccountItemVersion('a', remoteListId, itemId, 2)).rejects.toThrow('regression')
    await expect(storage.recordAccountItemVersion('a', crypto.randomUUID(), itemId, 4)).rejects.toThrow('mismatch')
    expect((await storage.readAccountItemVersions('a')).map(row => row.version)).toEqual([3])
    expect((await storage.readAccountItemVersions('b')).map(row => row.version)).toEqual([1])
    await storage.close()
  })
  it('atomically stores confirmed receipt and removes only matching queued operation', async () => {
    const storage = createStorage('receipt-' + crypto.randomUUID())
    const item = createItem('groceries', 'Сыр')
    const operation = { kind: 'cloud-add' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id, item }
    await storage.bindAccountList('a', 'groceries', remoteListId)
    await storage.saveAccountEdit('a', operation)
    await expect(storage.commitAccountReceipt('a', operation.operationId, remoteListId, crypto.randomUUID(), 1))
      .rejects.toThrow('does not match')
    expect(await storage.readAccountPending('a')).toEqual([operation])
    expect(await storage.readAccountItemVersions('a')).toEqual([])
    await storage.commitAccountReceipt('a', operation.operationId, remoteListId, item.id, 1)
    expect(await storage.readAccountPending('a')).toEqual([])
    expect((await storage.readAccountItemVersions('a')).map(row => row.version)).toEqual([1])
    await storage.close()
  })
  it('atomically deletes the account item and queues a versioned tombstone', async () => {
    const storage = createStorage('delete-' + crypto.randomUUID())
    const item = createItem('groceries', 'Хлеб')
    await storage.bindAccountList('a', 'groceries', remoteListId)
    await storage.saveAccountItem('a', item)
    const operation = {
      kind: 'cloud-delete' as const, operationId: crypto.randomUUID(),
      localListId: 'groceries' as const, remoteListId, itemId: item.id, expectedVersion: 2,
    }
    await storage.saveAccountEdit('a', operation)
    expect(await storage.readAccountItems('a')).toEqual([])
    expect(await storage.readAccountPending('a')).toEqual([{ ...operation, base: item }])
    await storage.close()
  })
})

it('upgrades v20 additively and rejects a pre-successor v20 client', async () => {
  const name = 'v20-' + crypto.randomUUID()
  const item = createItem('groceries','Хлеб')
  const old = await openDB(name,20,{upgrade(db) {
    const items = db.createObjectStore('accountItems',{keyPath:'key'})
    items.createIndex('byAccount','accountId')
    const operations = db.createObjectStore('accountOperations',{keyPath:'key'})
    operations.createIndex('byAccount','accountId')
  }})
  await old.put('accountItems',{key:JSON.stringify(['a',item.id]),accountId:'a',item})
  await old.put('accountOperations',{key:JSON.stringify(['a','legacy']),accountId:'a',operation:{kind:'upsert',operationId:'legacy',item}})
  old.close()
  const storage = createStorage(name)
  expect(await storage.readAccountItems('a')).toEqual([item])
  expect(await storage.readAccountPending('a')).toEqual([{kind:'upsert',operationId:'legacy',item}])
  await storage.close()
  await expect(openDB(name,20)).rejects.toMatchObject({name:'VersionError'})
})

it('keeps proven archived edit as an explicit conflict and creates only an independent queued purchase on confirmation',async()=>{
  const accountId=crypto.randomUUID(),storage=createStorage('late-archive-'+crypto.randomUUID())
  const localListId='groceries',item=createItem(localListId,'Milk')
  await storage.bindAccountList(accountId,localListId,remoteListId)
  await storage.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:1}])
  await storage.saveAccountItem(accountId,item);await storage.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const edited={...item,name:'Milk edited',quantity:2,unit:'l'}
  const op={kind:'cloud-update' as const,operationId:crypto.randomUUID(),localListId,remoteListId,itemId:item.id,
    expectedVersion:1,item:edited}
  await storage.saveAccountEdit(accountId,op)
  const claimed=await storage.claimAccountPending(accountId,op.operationId)
  if(claimed.kind!=='cloud-update')throw new Error('fixture')
  const proof={status:'archived' as const,listId:remoteListId,itemId:item.id,version:2,expired:false,
    evidenceOperationId:crypto.randomUUID(),archiveId:crypto.randomUUID(),archiveOrdinal:0}
  await storage.reconcileRejectedEdit(accountId,claimed,{conflict:{operationId:op.operationId,localListId,remoteListId,
    item:edited,remoteVersion:2,deleted:'cloud',lateRemoval:proof}})
  expect(await storage.readSyncableAccountPending(accountId)).toEqual([])
  await expect(storage.reconcileRejectedEdit(accountId,claimed,{serverVersion:2})).rejects.toThrow('подтверждение')
  const newItem={...edited,id:crypto.randomUUID(),createdAt:Date.now()}
  const replacement={kind:'cloud-add' as const,operationId:crypto.randomUUID(),localListId,remoteListId,itemId:newItem.id,item:newItem,
    preserveCreatedAt:true as const}
  await expect(storage.reconcileRejectedEdit(accountId,claimed,{serverVersion:2,lateResolution:{...proof,archiveOrdinal:1},replacement})).rejects.toThrow()
  await storage.reconcileRejectedEdit(accountId,claimed,{serverVersion:2,lateResolution:proof,replacement})
  expect(await storage.readAccountItems(accountId)).toEqual([newItem])
  expect(await storage.readAccountPending(accountId)).toEqual([replacement])
  expect((await storage.readAccountItemVersions(accountId)).find(v=>v.itemId===item.id)?.version).toBe(2)
  expect(await storage.readAccountArchive(accountId)).toBeNull()
  await storage.close()
})

it('reviews late add and moved item without inventing acceptance, changing the queue, or rebinding',async()=>{
  const {createLateOperationReview}=await import('./late-operation-review')
  const accountId=crypto.randomUUID(),source=crypto.randomUUID(),destination=crypto.randomUUID()
  const localListId='groceries',storage=createStorage('late-review-'+crypto.randomUUID())
  const moved=createItem(localListId,'Tea'),late=createItem(localListId,'Sugar'),movedId=crypto.randomUUID()
  await storage.bindAccountList(accountId,localListId,source)
  await storage.cacheAccountListMetadata(accountId,[{id:source,ownerId:accountId,name:'Source',kind:'oneoff',position:0,revision:1}])
  await storage.saveAccountItem(accountId,moved)
  await storage.recordAccountItemVersion(accountId,source,moved.id,1)
  await storage.cacheAccountListOrigins(accountId,[{ownerId:accountId,listId:source,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:'Source',kind:'oneoff',revision:1,
      items:[{...moved,version:1,quantity:null,unit:null,createdAt:new Date(moved.createdAt).toISOString()}]}}])
  const update={kind:'cloud-update' as const,operationId:crypto.randomUUID(),itemId:moved.id,item:{...moved,name:'Green tea'},
    localListId,remoteListId:source,expectedVersion:1}
  const add={kind:'cloud-add' as const,operationId:crypto.randomUUID(),itemId:late.id,item:late,localListId,remoteListId:source}
  await storage.saveAccountEdit(accountId,update)
  await storage.saveAccountEdit(accountId,add)
  await storage.reconcileRejectedEdit(accountId,add,{defer:true,lateReview:{status:'unknown',listId:source,itemId:null,expired:null}})
  const evidenceOperationId=crypto.randomUUID()
  const savedUpdate=(await storage.readAccountPending(accountId)).find(op=>op.operationId===update.operationId)
  if(savedUpdate?.kind!=='cloud-update')throw new Error('Missing update')
  await storage.reconcileRejectedEdit(accountId,savedUpdate,{defer:true,lateReview:{status:'moved',listId:source,itemId:moved.id,
    expired:false,version:2,evidenceOperationId,destinationListId:destination,destinationItemId:movedId}})
  const rpc=vi.fn(async(method:string,args:{p_item:string|null})=>({data:method==='inspect_e4_removal_v2'?
      args.p_item===null?{status:'unknown'}:{status:'moved',list_id:source,item_id:moved.id,expired:false,version:2,
        evidence_operation_id:evidenceOperationId,destination_list_id:destination,destination_item_id:movedId}:
      {position:'8',lists:[{id:destination,owner_id:accountId,name:'Recipient',kind:'permanent',position:0,revision:2}],
        items:[{id:movedId,list_id:destination,name:moved.name,purchased:false,version:1,quantity:null,unit:null,
          created_at:new Date(moved.createdAt).toISOString()}]},error:null}))
  const review=createLateOperationReview(storage,{rpc} as never,accountId,()=>true)
  await expect(review.item(add.operationId)).resolves.toMatchObject({
    original:{operation:add},evidence:{status:'unknown'},list:null,item:null,destination:null})
  await expect(review.item(update.operationId)).resolves.toMatchObject({
    original:{operation:update},evidence:{status:'moved'},item:null,destination:{list:{id:destination},item:{id:movedId}}})
  expect(await storage.readSyncableAccountPending(accountId)).toEqual([])
  expect(await storage.readAccountPending(accountId)).toEqual(expect.arrayContaining([add,savedUpdate]))
  expect(await storage.readAccountPending(crypto.randomUUID())).toEqual([])
  await storage.close()
})

it('uses a fresh moved receipt to stage a separate purchase and atomically retire the old update',async()=>{
  const {createLateOperationActions}=await import('./late-operation-review')
  const accountId=crypto.randomUUID(),source=crypto.randomUUID(),target=crypto.randomUUID(),id=crypto.randomUUID()
  const db=createStorage('late-independent-'+crypto.randomUUID())
  const item={...createItem('source','Tea'),id}
  await db.bindAccountList(accountId,'source',source)
  await db.bindAccountList(accountId,'target',target)
  const targetRow={id:target,ownerId:accountId,name:'Recipient',kind:'permanent' as const,position:0,revision:2}
  await db.cacheAccountListMetadata(accountId,[{...targetRow,id:source,name:'Original',revision:1},targetRow])
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,source,id,1)
  await db.cacheAccountListOrigins(accountId,[{ownerId:accountId,listId:source,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:'Original',kind:'permanent',revision:1,items:[{
      id,name:item.name,purchased:false,quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString(),version:1}]}}])
  const operationId=crypto.randomUUID()
  await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:id,item:{...item,name:'Green tea'},
    localListId:'source',remoteListId:source,expectedVersion:1})
  const [pending]=await db.readAccountPending(accountId)
  if(pending.kind!=='cloud-update')throw new Error('Missing update')
  const evidenceId=crypto.randomUUID(),movedId=crypto.randomUUID()
  await db.reconcileRejectedEdit(accountId,pending,{defer:true,lateReview:{status:'moved',listId:source,itemId:id,
    expired:false,version:2,evidenceOperationId:evidenceId,destinationListId:target,destinationItemId:movedId}})
  expect(await db.requestAccountItemCancellation(accountId,operationId,id)).toBe('changed')
  let revision=2
  const rpc=vi.fn(async(method:string)=>({error:null,data:method==='inspect_e4_removal_v2'?
    {status:'moved',list_id:source,item_id:id,expired:false,version:2,evidence_operation_id:evidenceId,
      destination_list_id:target,destination_item_id:movedId}:
    {position:'6',lists:[{id:target,owner_id:accountId,name:'Recipient',kind:'permanent',position:0,revision}],items:[]}}))
  const actions=createLateOperationActions(db,{rpc} as never,accountId,()=>true,()=>{})
  const shown=(await actions.run('item',operationId,'late-review'))!
  revision=3
  await expect(actions.run('item',operationId,'late-copy',shown)).rejects.toThrow('изменилось')
  expect(await db.readAccountPending(accountId)).toEqual([pending])
  revision=2
  await actions.run('item',operationId,'late-copy',shown)
  const [fresh]=await db.readAccountPending(accountId)
  expect(fresh).toMatchObject({kind:'cloud-add',localListId:'target',remoteListId:target,item:{name:'Green tea'}})
  expect(fresh.operationId).not.toBe(operationId)
  expect(await db.readAccountItems(accountId)).toMatchObject([{name:'Green tea',listId:'target'}])
  expect((await db.readAccountItems(accountId))[0].id).not.toBe(id)
  expect(await db.readAccountArchive(accountId)).toBeNull()
  expect(await db.readAccountPending(crypto.randomUUID())).toEqual([])
  await db.close()
})


it.each(['equivalent','different','stale'] as const)('handles a %s same-name purchase during reviewed late recovery',async scenario=>{
  const {createLateOperationActions}=await import('./late-operation-review')
  const {duplicatedItems}=await import('../domain/item-names')
  const accountId=crypto.randomUUID(),source=crypto.randomUUID(),target=crypto.randomUUID()
  const db=createStorage('late-name-'+crypto.randomUUID())
  const original={...createItem('source','Молоко'),quantity:2,unit:'л'}
  const existing={...createItem('target','МОЛОКО'),quantity:scenario==='different'?3:2,unit:'л'}
  await db.bindAccountList(accountId,'source',source)
  await db.bindAccountList(accountId,'target',target)
  const targetRow={id:target,ownerId:accountId,name:'Recipient',kind:'permanent' as const,position:0,revision:2}
  await db.cacheAccountListMetadata(accountId,[{...targetRow,id:source,name:'Original',revision:1},targetRow])
  await db.saveAccountItem(accountId,original)
  await db.recordAccountItemVersion(accountId,source,original.id,1)
  await db.saveAccountItem(accountId,existing)
  await db.recordAccountItemVersion(accountId,target,existing.id,1)
  await db.cacheAccountListOrigins(accountId,[{ownerId:accountId,listId:source,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:'Original',kind:'permanent',revision:1,items:[{
      id:original.id,name:original.name,purchased:false,quantity:2,unit:'л',createdAt:new Date(original.createdAt).toISOString(),version:1}]}}])
  const operationId=crypto.randomUUID()
  await db.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:original.id,item:original,
    localListId:'source',remoteListId:source,expectedVersion:1})
  const [pending]=await db.readAccountPending(accountId)
  if(pending.kind!=='cloud-update')throw new Error('Missing update')
  const evidenceOperationId=crypto.randomUUID()
  const proof={status:'moved' as const,listId:source,itemId:original.id,expired:false,version:2,evidenceOperationId,
    destinationListId:target,destinationItemId:existing.id}
  await db.reconcileRejectedEdit(accountId,pending,{defer:true,lateReview:proof})
  const rpc=vi.fn(async(method:string)=>({error:null,data:method==='inspect_e4_removal_v2'?
    {status:'moved',list_id:source,item_id:original.id,expired:false,version:2,evidence_operation_id:evidenceOperationId,
      destination_list_id:target,destination_item_id:existing.id}:
    {position:'6',lists:[{id:target,owner_id:accountId,name:'Recipient',kind:'permanent',position:0,revision:2}],
      items:[{id:existing.id,list_id:target,name:existing.name,purchased:false,quantity:existing.quantity,unit:existing.unit,
        version:scenario==='stale'?2:1,created_at:new Date(existing.createdAt).toISOString()}]}}))
  const actions=createLateOperationActions(db,{rpc} as never,accountId,()=>true,()=>{})
  const shown=await actions.run('item',operationId,'late-review')
  if(scenario==='stale'){
    await expect(actions.run('item',operationId,'late-copy',shown)).rejects.toThrow('изменились')
    expect(await db.readAccountPending(accountId)).toEqual([pending])
    expect(await db.readAccountItems(accountId)).toHaveLength(2)
  }else{
    await actions.run('item',operationId,'late-copy',shown)
    const items=await db.readAccountItems(accountId)
    expect(items).toContainEqual(existing)
    expect(items.some(row=>row.id===original.id)).toBe(false)
    if(scenario==='equivalent'){
      expect(items).toEqual([existing])
      expect(await db.readAccountPending(accountId)).toEqual([])
      expect(duplicatedItems(items)).toEqual([])
    }else{
      const [next]=await db.readAccountPending(accountId)
      expect(next).toMatchObject({kind:'cloud-add',remoteListId:target,item:{name:'Молоко',quantity:2,unit:'л'}})
      expect(duplicatedItems(items)[0]).toHaveLength(2)
      expect(items).toHaveLength(2)
    }
    await expect(actions.run('item',operationId,'late-copy',shown)).rejects.toThrow()
    expect(await db.readAccountItems(accountId)).toEqual(items)
  }
  expect(await db.readAccountArchive(accountId)).toBeNull()
  expect(await db.readAccountPending(crypto.randomUUID())).toEqual([])
  await db.close()
})

it.each(['equivalent','different','stale'] as const)('resolves an archived-item conflict with a %s same-name purchase',async scenario=>{
  const {createAccountSync}=await import('./account-sync')
  const {duplicatedItems}=await import('../domain/item-names')
  const accountId=crypto.randomUUID(),storage=createStorage('archive-name-'+crypto.randomUUID())
  const localListId='groceries',list={id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent' as const,position:0,revision:1}
  const intended={...createItem(localListId,'Milk'),quantity:2,unit:'l'}
  const existing={...createItem(localListId,'MILK'),quantity:scenario==='different'?3:2,unit:'l'}
  await storage.bindAccountList(accountId,localListId,remoteListId)
  await storage.cacheAccountListMetadata(accountId,[list])
  await storage.saveAccountItem(accountId,intended)
  await storage.recordAccountItemVersion(accountId,remoteListId,intended.id,1)
  await storage.cacheAccountListOrigins(accountId,[{ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),
    issuedAt:new Date().toISOString(),snapshot:{name:list.name,kind:list.kind,revision:1,items:[intended].map(item=>({
      ...item,version:1,createdAt:new Date(item.createdAt).toISOString()}))}}])
  const operationId=crypto.randomUUID()
  await storage.saveAccountEdit(accountId,{kind:'cloud-update',operationId,itemId:intended.id,item:intended,
    localListId,remoteListId,expectedVersion:1})
  const operation=await storage.claimAccountPending(accountId,operationId)
  if(operation.kind!=='cloud-update')throw new Error('fixture')
  const wireProof={status:'archived',list_id:remoteListId,item_id:intended.id,version:2,expired:false,
    evidence_operation_id:crypto.randomUUID(),archive_id:crypto.randomUUID(),archive_ordinal:0}
  const lateRemoval=parseRemovalEvidence(wireProof,remoteListId,intended.id)
  if(lateRemoval.status!=='archived')throw new Error('fixture')
  const conflict={operationId,localListId,remoteListId,item:intended,remoteVersion:2,deleted:'cloud' as const,lateRemoval}
  await storage.reconcileRejectedEdit(accountId,operation,{conflict})
  await storage.importRemoteOnlyBatch(accountId,remoteListId,[{item:existing,version:1}])
  const rpc=vi.fn(async(method:string)=>({error:null,data:method==='inspect_e4_removal_v2'?wireProof:
    {position:'8',lists:[{...list,owner_id:accountId}],items:[{...existing,list_id:remoteListId,
      version:scenario==='stale'?2:1,created_at:new Date(existing.createdAt).toISOString()}]}}))
  const sync=createAccountSync(storage,{rpc} as never,{accountId,localListId,remoteListId,isActive:()=>true,v2Removal:true})
  if(scenario==='stale'){
    await expect(sync.resolveItemDeletion(conflict,true)).rejects.toThrow('изменились')
    expect(await storage.readItemDeletionConflicts(accountId)).toEqual([conflict])
    expect(await storage.readAccountPending(accountId)).toEqual([operation])
  }else{
    await sync.resolveItemDeletion(conflict,true)
    const items=await storage.readAccountItems(accountId)
    expect(items).toContainEqual(existing)
    expect(items.some(item=>item.id===intended.id)).toBe(false)
    expect(await storage.readItemDeletionConflicts(accountId)).toEqual([])
    if(scenario==='equivalent'){
      expect(items).toEqual([existing])
      expect(await storage.readAccountPending(accountId)).toEqual([])
    }else{
      expect(duplicatedItems(items)[0]).toHaveLength(2)
      expect(await storage.readAccountPending(accountId)).toMatchObject([{kind:'cloud-add',item:{name:'Milk',quantity:2}}])
    }
    await expect(sync.resolveItemDeletion(conflict,true)).rejects.toThrow('no longer available')
  }
  expect(await storage.readAccountArchive(accountId)).toBeNull()
  await storage.close()
})

it.each(['list','account'] as const)('reconciles a lost late-purchase reply after reopening the %s queue',async mode=>{
  const {createAccountSync}=await import('./account-sync')
  const {flushAccountBatch}=await import('./account-batch')
  const accountId=crypto.randomUUID(),other=crypto.randomUUID(),dbName='late-add-'+crypto.randomUUID()
  const localListId='groceries',isActive=()=>true
  let storage=createStorage(dbName)
  await storage.bindAccountList(accountId,localListId,remoteListId)
  await storage.bindAccountList(other,localListId,remoteListId)
  const item={...createItem(localListId,'Milk'),quantity:2,unit:'l'}
  const existing={...createItem(localListId,'MILK'),quantity:3,unit:'l'}
  const operation={kind:'cloud-add' as const,operationId:crypto.randomUUID(),localListId,remoteListId,itemId:item.id,item,
    recoverEquivalent:true as const}
  await storage.saveAccountEdit(accountId,operation)
  await storage.saveAccountItem(other,item)
  await storage.importRemoteOnlyBatch(accountId,remoteListId,[{item:existing,version:2}])

  const result={operation_id:operation.operationId,owner_id:accountId,list_id:remoteListId,item_id:item.id,
    equivalent_item_id:existing.id,outcome:'equivalent',item_version:1,list_revision:8}
  const rpc=vi.fn<(method:string,args:Record<string,unknown>)=>Promise<{data:unknown,error:unknown}>>()
    .mockResolvedValueOnce({data:null,error:{message:'Response lost'}})
    .mockResolvedValueOnce({data:{...result,owner_id:other},error:null})
    .mockResolvedValue({data:result,error:null})
  const client={rpc} as never
  const flush=()=>mode==='account'
    ?flushAccountBatch(storage,client,accountId,isActive,()=>{})
    :createAccountSync(storage,client,{accountId,localListId,remoteListId,isActive}).flush()
  await expect(flush()).rejects.toMatchObject({message:'Response lost'})
  expect(await storage.readAccountPending(accountId)).toEqual([operation])
  expect(await storage.requestAccountItemCancellation(accountId,operation.operationId,item.id)).toBe('changed')
  await storage.close()
  storage=createStorage(dbName)

  await expect(flush()).rejects.toThrow('Invalid late purchase receipt identity')
  expect(await storage.readAccountPending(accountId)).toEqual([operation])
  await flush()
  expect(new Set(rpc.mock.calls.map(call=>JSON.stringify(call))).size).toBe(1)
  expect(rpc.mock.calls[0][0]).toBe('add_e4_late_purchase_v2')
  expect(await storage.readAccountPending(accountId)).toEqual([])
  expect(await storage.readAccountItems(accountId)).toEqual([existing])
  expect(await storage.readAccountItems(other)).toEqual([item])
  expect(await storage.readAccountArchive(accountId)).toBeNull()
  await storage.close()
})
