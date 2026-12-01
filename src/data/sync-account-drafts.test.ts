import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { openDB } from 'idb'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createStorage } from './storage'
import { syncAccountDrafts } from './sync-account-drafts'
import { createItem } from '../domain/shopping'
import { cloudAwareItemStore } from './cloud-aware-item-store'

const accountA = '90000000-0000-4000-8000-000000000001'
const accountB = '90000000-0000-4000-8000-000000000002'
const remoteId = '90000000-0000-4000-8000-000000000003'

async function fixture() {
  const dbName = 'account-drafts-' + crypto.randomUUID()
  const storage = createStorage(dbName)
  await storage.migrateLegacyGuestToProfile()
  await storage.markGuestCutoverReady()
  await storage.ensureVerifiedAccountProfile(accountA)
  await storage.ensureVerifiedAccountProfile(accountB)
  const list = { id: crypto.randomUUID(), name: 'На дачу', kind: 'oneoff' as const, symbol: '🛒', createdAt: 42 }
  await storage.saveAccountDraftList(accountA, list)
  return { storage, dbName, list }
}

const client = (rpc: ReturnType<typeof vi.fn>) => ({ rpc } as unknown as Pick<SupabaseClient, 'rpc'>)
const receipt = (args: { p_operation: string; p_name: string }) => ({ error: null, data: {
  operation_id: args.p_operation, list_id: remoteId, owner_id: accountA,
  name: args.p_name, kind: 'oneoff', position: 0, revision: 0,
} })

it('keeps a draft and its queued completion across restart and promotes exactly once after a lost response', async () => {
  const { storage, dbName, list } = await fixture()
  const item = { ...createItem(list.id, 'Хлеб'), purchased: true }
  await cloudAwareItemStore(storage, accountA).saveMany([item])
  const request = { accountId: accountA, localListId: list.id, remoteListId: list.id, name: list.name,
    operationId: crypto.randomUUID(), createdAt: 10, mode: 'archive_purchased' as const, confirmedItemIds: [item.id] }
  await storage.queueAccountCompletion(request, true)
  await expect(cloudAwareItemStore(storage, accountA).save({ ...item, purchased: false })).rejects.toThrow()
  expect(await storage.hasAccountSyncWork(accountA)).toBe(true)
  expect(await storage.hasAccountSyncWork(accountB)).toBe(false)
  await storage.close()
  const restarted = createStorage(dbName)
  const rpc = vi.fn().mockRejectedValueOnce(new Error('Network error')).mockImplementation(async (_name, args) => receipt(args))
  expect((await syncAccountDrafts(restarted, client(rpc), accountB, () => true)).promoted).toEqual([])
  expect(rpc).not.toHaveBeenCalled()
  expect((await syncAccountDrafts(restarted, client(rpc), accountA, () => true)).failed).toBe(true)
  expect(await restarted.readAccountItems(accountA)).toEqual([item])
  expect(await restarted.readAccountArchive(accountA)).toBeNull()
  expect((await syncAccountDrafts(restarted, client(rpc), accountA, () => true)).promoted).toHaveLength(1)
  expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1])
  expect(await restarted.readAccountDraftLists(accountA)).toEqual([])
  expect(await restarted.readAccountPending(accountA)).toMatchObject([{ itemId: item.id, remoteListId: remoteId }])
  expect(await restarted.readAccountCompletionRequests(accountA)).toEqual([{ ...request, remoteListId: remoteId, fromLocalCopy: true, localKind: 'oneoff' }])
  expect((await syncAccountDrafts(restarted, client(rpc), accountA, () => true)).promoted).toEqual([])
  await restarted.close()
})

it('keeps items on a name conflict, allows a fresh name and hands off to an already bound remote list', async () => {
  const { storage, list } = await fixture()
  const item = createItem(list.id, 'Яйца')
  await cloudAwareItemStore(storage, accountA).saveMany([item])
  const rpc = vi.fn().mockResolvedValueOnce({ error: { code: '23505' } }).mockImplementation(async (_name, args) => receipt(args))
  expect((await syncAccountDrafts(storage, client(rpc), accountA, () => true)).nameConflict).toBe(true)
  expect(await storage.readAccountDraftLists(accountA)).toMatchObject([{ nameConflict: true }])
  await storage.saveAccountDraftList(accountA, { ...(await storage.readAccountDraftLists(accountA))[0], name: 'На дачу в субботу' })
  await storage.bindAccountList(accountA, remoteId, remoteId)
  await syncAccountDrafts(storage, client(rpc), accountA, () => true)
  expect(rpc.mock.calls[0][1].p_operation).not.toBe(rpc.mock.calls[1][1].p_operation)
  expect(await storage.readAccountListMappings(accountA)).toMatchObject([{ localListId: remoteId, remoteListId: remoteId }])
  expect(await storage.readAccountItems(accountA)).toEqual([{ ...item, listId: remoteId }])
  await storage.close()
})

it('cancels an unsent completion and unlocks the saved list without creating archive data', async () => {
  const { storage, list } = await fixture()
  const item = createItem(list.id, 'Чай')
  await cloudAwareItemStore(storage, accountA).saveMany([item])
  const request = { accountId: accountA, localListId: list.id, remoteListId: list.id, name: list.name,
    operationId: crypto.randomUUID(), createdAt: 10, mode: 'all_purchased' as const }
  await storage.queueAccountCompletion(request, true)
  expect(await storage.cancelUnsentAccountCompletion(request)).toBe(true)
  await cloudAwareItemStore(storage, accountA).remove(item.id)
  expect(await storage.readAccountItems(accountA)).toEqual([])
  expect(await storage.readAccountArchive(accountA)).toBeNull()
  await storage.close()
})


it('edits a provably unsent draft and sends only the final payload, preserving its items', async () => {
  const { storage, list } = await fixture()
  try {
    const [original] = await storage.readAccountDraftLists(accountA)
    const item = createItem(list.id, 'Сыр')
    await cloudAwareItemStore(storage, accountA).saveMany([item])
    await storage.editUnsentAccountDraft(accountA, list.id, original.operationId, { name: 'Поездка', kind: 'permanent', symbol: '🎁' })
    const [edited] = await storage.readAccountDraftLists(accountA)
    expect(edited).toMatchObject({ id: list.id, name: 'Поездка', kind: 'permanent', symbol: '🎁', neverDispatched: true })
    expect(edited.operationId).not.toBe(original.operationId)
    expect(await storage.claimAccountDraft(original)).toBeUndefined()
    expect(await storage.readAccountItems(accountA)).toEqual([item])
    const rpc = vi.fn().mockImplementation(async (_name, args) => ({ ...receipt(args), data: { ...receipt(args).data, kind: 'permanent' } }))
    expect((await syncAccountDrafts(storage, client(rpc), accountA, () => true)).promoted).toHaveLength(1)
    expect(rpc).toHaveBeenCalledWith('create_e4_list', { p_operation: edited.operationId, p_name: 'Поездка', p_kind: 'permanent' })
    expect(await storage.readAccountListMappings(accountA)).toMatchObject([{ symbol: '🎁' }])
  } finally { await storage.close() }
})

it('claim wins against edits across connections and stays locked after restart and transport failure', async () => {
  const { storage, dbName, list } = await fixture()
  const second = createStorage(dbName)
  const [draft] = await storage.readAccountDraftLists(accountA)
  try {
    expect(await storage.claimAccountDraft(draft)).toMatchObject({ neverDispatched: false })
    await expect(second.editUnsentAccountDraft(accountA, list.id, draft.operationId, { name: 'Другой' })).rejects.toThrow()
    await storage.close()
    const rpc = vi.fn().mockRejectedValue(new Error('Lost response'))
    expect((await syncAccountDrafts(second, client(rpc), accountA, () => true)).failed).toBe(true)
    await expect(second.editUnsentAccountDraft(accountA, list.id, draft.operationId, { kind: 'permanent' })).rejects.toThrow()
    expect(await second.readAccountDraftLists(accountA)).toMatchObject([{ operationId: draft.operationId, name: list.name, kind: list.kind, neverDispatched: false }])
  } finally { await second.close() }
})

it('rejects unknown legacy delivery, a foreign account, and a pending completion without changing the draft', async () => {
  const { storage, dbName, list } = await fixture()
  const [draft] = await storage.readAccountDraftLists(accountA)
  try {
    await expect(storage.editUnsentAccountDraft(accountB, list.id, draft.operationId, { name: 'Другой' })).rejects.toThrow()
    const item = createItem(list.id, 'Чай')
    await cloudAwareItemStore(storage, accountA).saveMany([item])
    const request = { accountId: accountA, localListId: list.id, remoteListId: list.id, name: list.name,
      operationId: crypto.randomUUID(), createdAt: 10, mode: 'all_purchased' as const }
    await storage.queueAccountCompletion(request, true)
    await expect(storage.editUnsentAccountDraft(accountA, list.id, draft.operationId, { kind: 'permanent' })).rejects.toThrow()
    expect(await storage.cancelUnsentAccountCompletion(request)).toBe(true)
    const raw = await openDB(dbName)
    const key = JSON.stringify([accountA, list.id])
    const row = await raw.get('accountDraftLists', key)
    delete row.neverDispatched
    await raw.put('accountDraftLists', row)
    raw.close()
    await expect(storage.editUnsentAccountDraft(accountA, list.id, draft.operationId, { name: 'Другой' })).rejects.toThrow()
    expect(await storage.readAccountDraftLists(accountA)).toMatchObject([{ operationId: draft.operationId, name: list.name, kind: list.kind }])
    expect(await storage.claimAccountDraft(draft)).toMatchObject({ neverDispatched: false })
  } finally { await storage.close() }
})

it('keeps the existing unique-name guard for unsent draft edits', async () => {
  const { storage, list } = await fixture()
  try {
    const [draft] = await storage.readAccountDraftLists(accountA)
    await storage.saveAccountDraftList(accountA, { ...list, id: crypto.randomUUID(), name: 'Занято' })
    await expect(storage.editUnsentAccountDraft(accountA, list.id, draft.operationId, { name: '  ЗАНЯТО ' })).rejects.toThrow('уже существует')
    expect((await storage.readAccountDraftLists(accountA)).find(row => row.id === list.id)).toMatchObject({ name: list.name, operationId: draft.operationId })
  } finally { await storage.close() }
})

it('preserves the confirmed draft intent for separate review across promotion without attaching a server key',async()=>{
  const {enqueueCandidateCompletion}=await import('./list-intent-enqueue')
  const {storage,list}=await fixture()
  const item={...createItem(list.id,'Хлеб'),purchased:true}
  await cloudAwareItemStore(storage,accountA).save(item)
  const request={accountId:accountA,localListId:list.id,remoteListId:list.id,name:list.name,operationId:crypto.randomUUID(),
    mode:'all_purchased' as const,createdAt:1,localKind:list.kind}
  await expect(enqueueCandidateCompletion(storage,request,true,[{...item,name:'Другое'}])).rejects.toThrow('изменился')
  await enqueueCandidateCompletion(storage,request,true,[item])
  expect(await storage.cancelUnsentAccountCompletion(request)).toBe(false)
  expect((await storage.readLocalCompletionView(accountA)).snapshots).toBeNull()
  const rpc=vi.fn().mockImplementation(async(_name,args)=>receipt(args))
  await syncAccountDrafts(storage,client(rpc),accountA,()=>true)
  const [stored]=await storage.readAccountCompletionRequests(accountA)
  expect(stored).toMatchObject({operationId:request.operationId,draftSourceId:list.id,
    remoteListId:remoteId,reviewOnly:true})
  expect(stored.v2).toBeUndefined()
  const key={...stored,kind:'completion' as const}
  expect(await storage.readUnsentListIntentReview(key)).toMatchObject({reason:'draft',
    source:{items:[[item.id,'Хлеб',true,null,null]]}})
  expect(await storage.discardUnsentListIntentReview(key,0)).toBe(true)
  expect(await storage.readAccountPending(accountA)).toMatchObject([{itemId:item.id}])
  expect(await storage.readAccountCompletionRequests(accountB)).toEqual([])
  await storage.close()
})

it('restores explicit late list metadata into a separate empty draft only with proven removal',async()=>{
  const {storage,list}=await fixture()
  const localId=crypto.randomUUID()
  const metadata={id:remoteId,ownerId:accountA,name:'Original',kind:'oneoff' as const,position:1,revision:1}
  await storage.bindAccountList(accountA,localId,remoteId)
  await storage.cacheAccountListMetadata(accountA,[metadata])
  await storage.queueLocalListChange(accountA,localId,'kind','permanent')
  const [change]=await storage.readLocalListChanges(accountA)
  const unknown={status:'unknown' as const,listId:remoteId,itemId:null,expired:null}
  await storage.retainLateListChange(accountA,change,unknown)
  const [saved]=await storage.readLocalListChanges(accountA)
  await expect(storage.reconcileLateListReview(accountA,saved,unknown,true,()=>true)).rejects.toThrow('не подтверждена')
  await storage.reconcileLateListReview(accountA,saved,{status:'deleted',listId:remoteId,itemId:null,
    expired:false,evidenceOperationId:crypto.randomUUID(),version:2},true,()=>true)
  const restored=(await storage.readAccountDraftLists(accountA)).find(row=>row.id!==list.id)
  expect(restored).toMatchObject({name:'Original',kind:'permanent',neverDispatched:true})
  expect(restored?.id).not.toBe(localId)
  expect(await storage.readLocalListChanges(accountA)).toEqual([])
  expect(await storage.readAccountArchive(accountA)).toBeNull()
  expect(await storage.readAccountDraftLists(accountB)).toEqual([])
  await storage.close()
})

it('restores late metadata as a new independent intention even if a same-name cloud list appeared',async()=>{
  for(const key of ['VITE_CLOUD_LIST_EQUIVALENCE','VITE_CLOUD_LIST_SORT','VITE_CLOUD_LIST_SYMBOLS','VITE_LIST_INTENTS_V2','VITE_SYNC_EVENTS'])vi.stubEnv(key,'true')
  const {storage,list}=await fixture()
  try{
    const oldLocal=crypto.randomUUID(),targetLocal=crypto.randomUUID(),targetRemote=crypto.randomUUID()
    await storage.bindAccountList(accountA,oldLocal,remoteId)
    await storage.bindAccountList(accountA,targetLocal,targetRemote)
    const source={id:remoteId,ownerId:accountA,name:'Old',kind:'oneoff' as const,symbol:'🛒',position:1,revision:1}
    const target={...source,id:targetRemote,name:'New',position:2}
    await storage.cacheAccountListMetadata(accountA,[source])
    await storage.queueLocalListChange(accountA,oldLocal,'rename','New')
    const [change]=await storage.readLocalListChanges(accountA)
    await storage.cacheAccountListMetadata(accountA,[source,target])
    await storage.retainLateListChange(accountA,change,{status:'deleted',listId:remoteId,itemId:null,expired:false,evidenceOperationId:crypto.randomUUID(),version:2})
    const [saved]=await storage.readLocalListChanges(accountA)
    await storage.reconcileLateListReview(accountA,saved,{status:'deleted',listId:remoteId,itemId:null,expired:false,evidenceOperationId:crypto.randomUUID(),version:2},true,()=>true)
    const restored=(await storage.readAccountDraftLists(accountA)).find(row=>row.id!==list.id)
    expect(restored).toMatchObject({name:'New',kind:'oneoff',symbol:'🛒',neverDispatched:true})
    expect(restored?.id).not.toBe(oldLocal)
    expect(await storage.readAccountItems(accountA)).toEqual([])
    expect(await storage.readAccountArchive(accountA)).toBeNull()
    expect(await storage.readLocalListChanges(accountA)).toEqual([])
  }finally{await storage.close();vi.unstubAllEnvs()}
})

it('cloud symbol contract preserves claimed creation replay, queued edits and authoritative feed across restart', async () => {
  vi.stubEnv('VITE_CLOUD_LIST_SYMBOLS','true')
  const { storage, dbName, list } = await fixture()
  let reopened: ReturnType<typeof createStorage> | undefined
  try {
    const [before] = await storage.readAccountDraftLists(accountA)
    await storage.editUnsentAccountDraft(accountA, list.id, before.operationId, {symbol:'🎁'})
    const rpc = vi.fn().mockRejectedValueOnce(new Error('Lost response')).mockImplementation(async (_name,args) => ({
      ...receipt(args), data:{...receipt(args).data,symbol:args.p_symbol}
    }))
    expect((await syncAccountDrafts(storage,client(rpc),accountA,()=>true)).failed).toBe(true)
    const [claimed] = await storage.readAccountDraftLists(accountA)
    expect(claimed).toMatchObject({symbolProtocol:true,neverDispatched:false,symbol:'🎁'})
    await storage.close()
    reopened = createStorage(dbName)
    expect((await syncAccountDrafts(reopened,client(rpc),accountA,()=>true)).promoted).toHaveLength(1)
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1])
    expect(rpc).toHaveBeenLastCalledWith('create_e4_list_symbol_v2',{
      p_operation:claimed.operationId,p_name:list.name,p_kind:list.kind,p_symbol:'🎁'
    })
    expect(await reopened.readAccountDraftLists(accountA)).toEqual([])
    expect(await reopened.readAccountListMappings(accountA)).toMatchObject([{metadata:{symbol:'🎁'}}])
    const created={id:remoteId,ownerId:accountA,name:list.name,kind:list.kind,position:0,revision:0,symbol:'🎁'}
    await reopened.cacheAccountListMetadata(accountA,[created])
    await reopened.queueLocalListChange(accountA,list.id,'symbol','🐾')
    const [change]=await reopened.readLocalListChanges(accountA)
    expect(change).toMatchObject({before:{symbol:'🎁'},change:{action:'symbol',symbol:'🐾'}})
    expect(await reopened.readLocalListMappings(accountA)).toMatchObject([{metadata:{symbol:'🐾'}}])
    const prepared=await reopened.prepareLocalListChange(accountA,change,created)
    await reopened.close()
    reopened=createStorage(dbName)
    expect(await reopened.readLocalListChanges(accountA)).toMatchObject([{operationId:change.operationId,prepared}])
    const { sendCloudListChange }=await import('./e4-cloud-list-operations')
    const edited={...created,symbol:'🐾',revision:1}
    const mutate=vi.fn().mockResolvedValue({data:{operation_id:change.operationId,list_id:remoteId,
      name:edited.name,kind:edited.kind,position:0,revision:1,symbol:'🐾'},error:null})
    expect(await sendCloudListChange(client(mutate),prepared,change.operationId,change.change)).toEqual(edited)
    expect(mutate).toHaveBeenCalledWith('apply_e4_list_symbol_v2',{
      p_operation:change.operationId,p_list:remoteId,p_expected_revision:0,p_symbol:'🐾'
    })
    await reopened.cacheAccountListMetadata(accountA,[edited])
    await reopened.finishLocalListChange(accountA,change)
    await reopened.applyAccountFeed(accountA,undefined,'1',[{entity:'list',listId:remoteId,metadata:edited}],true,()=>true)
    const fromSecondDevice={...edited,symbol:'🍎',revision:2}
    await reopened.applyAccountFeed(accountA,'1','2',[{entity:'list',listId:remoteId,metadata:fromSecondDevice}],false,()=>true)
    // An old-shaped metadata event cannot erase the confirmed symbol.
    const {symbol:_symbol,...legacy}=fromSecondDevice
    await reopened.applyAccountFeed(accountA,'2','3',[{entity:'list',listId:remoteId,metadata:{...legacy,revision:3}}],false,()=>true)
    expect(await reopened.readAccountFeedLists(accountA)).toMatchObject([{symbol:'🍎',revision:3}])
    expect(await reopened.readLocalListChanges(accountA)).toEqual([])
    expect(await reopened.readAccountListMappings(accountB)).toEqual([])
  } finally { await (reopened??storage).close(); vi.unstubAllEnvs() }
})

it('v23 initializes old symbols once and leaves frozen drafts, imports and queued commands intact',async()=>{
  const dbName='symbols-v22-'+crypto.randomUUID()
  const raw=await openDB(dbName,22,{upgrade(db){
    db.createObjectStore('lists',{keyPath:'id'})
    for(const store of ['profileLists','accountListMappings','accountDraftLists']){
      const rows=db.createObjectStore(store,{keyPath:'key'})
      rows.createIndex(store==='profileLists'?'byProfile':'byAccount',store==='profileLists'?'profileId':'accountId')
    }
    db.createObjectStore('guestImports',{keyPath:'key'})
  }})
  const base={name:'Продукты',kind:'permanent',symbol:'🎒',createdAt:1}
  await raw.put('lists',{id:'groceries',...base})
  await raw.put('profileLists',{key:'p',profileId:'p',record:{id:'local',...base,name:'Дача'}})
  const pending={operationId:crypto.randomUUID(),sequence:1,localListId:'bound',remoteListId:remoteId,
    change:{action:'rename',name:'Later'},before:{name:'Продукты',kind:'permanent',position:0}}
  await raw.put('accountListMappings',{key:JSON.stringify([accountA,'bound']),accountId:accountA,
    localListId:'bound',remoteListId:remoteId,symbol:'🎁',metadata:pending.before,pendingMetadata:[pending]})
  const claimed={key:JSON.stringify([accountA,'claimed']),accountId:accountA,id:'claimed',...base,
    operationId:crypto.randomUUID(),neverDispatched:false}
  const unsent={...claimed,key:JSON.stringify([accountA,'unsent']),id:'unsent',name:'Дача',
    operationId:crypto.randomUUID(),neverDispatched:true}
  await raw.put('accountDraftLists',claimed);await raw.put('accountDraftLists',unsent)
  const frozen={key:'import',accountId:accountA,operationId:crypto.randomUUID(),imported:false,lists:[base],items:[],archives:[]}
  await raw.put('guestImports',frozen);raw.close()
  const upgraded=createStorage(dbName)
  try {
    expect(await upgraded.readLocalListChanges(accountA)).toEqual([pending])
    const actual=await openDB(dbName)
    expect(actual.version).toBe(25)
    expect(await actual.get('lists','groceries')).toMatchObject({symbol:'🥬'})
    expect(await actual.get('profileLists','p')).toMatchObject({record:{symbol:'🛒'}})
    expect(await actual.get('accountDraftLists',claimed.key)).toEqual(claimed)
    expect(await actual.get('accountDraftLists',unsent.key)).toEqual({...unsent,symbol:'🛒'})
    expect(await actual.get('guestImports','import')).toEqual(frozen)
    expect(await actual.get('accountListMappings',JSON.stringify([accountA,'bound']))).toMatchObject({symbol:'🥬',pendingMetadata:[pending]})
    await actual.put('lists',{id:'groceries',...base,symbol:'🍎'});actual.close()
  } finally { await upgraded.close() }
  const again=createStorage(dbName)
  try {expect(await again.readLists()).toMatchObject([{id:'groceries',symbol:'🍎'}])}
  finally {await again.close()}
})


it('keeps sort choices independent of the draft create receipt and retries after reopening',async()=>{
  const {storage,dbName,list}=await fixture()
  const draft=(await storage.readAccountDraftLists(accountA))[0]
  const claimed=await storage.claimAccountDraft(draft)
  expect(claimed).toBeDefined()
  await storage.queueAccountListSort(accountA,list.id,'name-asc')
  expect((await storage.readAccountDraftLists(accountA))[0].operationId).toBe(draft.operationId)
  const localId=await storage.promoteAccountDraft(claimed!,{id:remoteId,ownerId:accountA,name:list.name,kind:list.kind,position:0})
  expect(localId).toBe(list.id)
  await storage.queueAccountListSort(accountA,list.id,'quantity-desc')
  const pending=await storage.readPendingAccountListSorts(accountA)
  expect(pending.map(op=>op.mode)).toEqual(['name-asc','quantity-desc'])
  expect(await storage.readPendingAccountListSorts(accountB)).toEqual([])
  expect(await storage.hasAccountSyncWork(accountA)).toBe(true)
  expect(await storage.hasAccountSyncWork(accountB)).toBe(false)
  await storage.close()
  const reopened=createStorage(dbName)
  try {
    expect(await reopened.readPendingAccountListSorts(accountA)).toEqual(pending)
    expect(await reopened.readLocalListMappings(accountA)).toMatchObject([{metadata:{sortMode:'quantity-desc'}}])
    const {syncAccountListSorts}=await import('./cloud-list-sort')
    const rpc=vi.fn().mockRejectedValueOnce(new Error('Lost response')).mockImplementation(async(_name,args)=>({error:null,data:{
      operation_id:args.p_operation,list_id:remoteId,owner_id:accountA,sort_mode:args.p_sort_mode,sort_revision:args.p_sort_mode==='name-asc'?1:2
    }}))
    expect(await syncAccountListSorts(reopened,client(rpc),accountA,()=>true)).toEqual({failed:true})
    expect(await reopened.readPendingAccountListSorts(accountA)).toEqual(pending)
    expect(await syncAccountListSorts(reopened,client(rpc),accountA,()=>true)).toEqual({failed:false})
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1])
    expect(await reopened.readPendingAccountListSorts(accountA)).toEqual([])
    await reopened.cacheAccountListMetadata(accountA,[{id:remoteId,ownerId:accountA,name:list.name,kind:list.kind,position:0,revision:0,sortMode:'name-asc',sortRevision:1}])
    expect(await reopened.readLocalListMappings(accountA)).toMatchObject([{metadata:{sortMode:'quantity-desc',sortRevision:2}}])
    await reopened.cacheAccountListMetadata(accountA,[{id:remoteId,ownerId:accountA,name:list.name,kind:list.kind,position:0,revision:0,sortMode:'name-desc',sortRevision:3}])
    expect(await reopened.readLocalListMappings(accountA)).toMatchObject([{metadata:{sortMode:'name-desc',sortRevision:3}}])
  } finally {await reopened.close()}
})

it('059 freezes the root/choice and keeps target work and purchases when adopting an equivalent list',async()=>{
  const {storage,dbName,list}=await fixture()
  let reopened:ReturnType<typeof createStorage>|undefined
  try {
    const {parseListCreationReceipt}=await import('./e4-list-equivalence')
    const initial=(await storage.readAccountDraftLists(accountA))[0]
    const claimed=(await storage.claimAccountDraft(initial,true))!
    expect(claimed).toMatchObject({operationId:initial.operationId,equivalenceProtocol:true,neverDispatched:false})
    const targetId='existing-target'
    await storage.bindAccountList(accountA,targetId,remoteId)
    const current={id:remoteId,ownerId:accountA,name:list.name,kind:'permanent' as const,symbol:'🍎',
      position:0,revision:4,sortMode:'recent' as const,sortRevision:0}
    await storage.cacheAccountListMetadata(accountA,[current])
    const targetItem=createItem(targetId,'Молоко'),draftItem=createItem(list.id,'Молоко')
    await cloudAwareItemStore(storage,accountA).saveMany([targetItem])
    await cloudAwareItemStore(storage,accountA).saveMany([draftItem])
    await storage.queueLocalListChange(accountA,targetId,'rename','Другое имя')
    const priorItemOps=await storage.readAccountPending(accountA)
    const priorMetadataOps=await storage.readLocalListChanges(accountA)
    const candidate={id:remoteId,name:current.name,kind:current.kind,symbol:current.symbol,revision:current.revision}
    const incoming={name:claimed.name,kind:claimed.kind,symbol:claimed.symbol}
    const wire={operation_id:claimed.operationId,conflict_operation_id:null,owner_id:accountA,outcome:'conflict',
      incoming,candidate,list_id:remoteId,name:current.name,kind:current.kind,symbol:current.symbol,
      revision:4,position:0,sort_mode:'recent',sort_revision:0}
    const conflict=parseListCreationReceipt(wire,claimed)
    expect(await storage.recordAccountDraftCreationReceipt(claimed,conflict)).toBe(true)
    const decision=await storage.queueAccountDraftCreationDecision(accountA,list.id,claimed.operationId,candidate,'keep_existing')
    await expect(storage.queueAccountDraftCreationDecision(accountA,list.id,claimed.operationId,candidate,'apply_incoming')).rejects.toThrow()
    await storage.close()
    reopened=createStorage(dbName)
    const saved=(await reopened.readAccountDraftLists(accountA))[0]
    expect(saved).toMatchObject({operationId:claimed.operationId,creationDecision:decision})
    const final=parseListCreationReceipt({...wire,operation_id:decision.operationId,conflict_operation_id:claimed.operationId,outcome:'adopted'},saved,decision)
    expect(await reopened.recordAccountDraftCreationReceipt(saved,final)).toBe(true)
    const confirmed=(await reopened.readAccountDraftLists(accountA))[0]
    expect(await reopened.promoteAccountDraft(confirmed,current,final)).toBe(targetId)
    expect(await reopened.readAccountDraftLists(accountA)).toEqual([])
    expect(await reopened.readAccountItems(accountA)).toEqual(expect.arrayContaining([targetItem,{...draftItem,listId:targetId}]))
    expect(await reopened.readLocalListChanges(accountA)).toEqual(priorMetadataOps)
    expect(await reopened.readAccountPending(accountA)).toEqual(expect.arrayContaining(priorItemOps))
    expect(await reopened.readSyncableAccountPending(accountA)).toEqual(priorItemOps)
    const recovery=(await reopened.readAccountPending(accountA)).find(op=>op.kind==='cloud-add'&&op.itemId===draftItem.id)!
    await expect(reopened.claimAccountPending(accountA,recovery.operationId)).rejects.toThrow('no longer pending')
    expect(await reopened.readAccountPending(accountA)).toEqual(expect.arrayContaining([expect.objectContaining({
      kind:'cloud-add',localListId:targetId,remoteListId:remoteId,itemId:draftItem.id,recoverEquivalent:true
    })]))
    const beforeReplay=await reopened.readAccountPending(accountA)
    expect(await reopened.promoteAccountDraft(confirmed,current,final)).toBe(targetId)
    expect(await reopened.readAccountPending(accountA)).toEqual(beforeReplay)
    const ordinary=priorItemOps[0]
    await reopened.claimAccountPending(accountA,ordinary.operationId)
    await reopened.commitAccountReceipt(accountA,ordinary.operationId,remoteId,targetItem.id,1,5)
    expect(await reopened.readSyncableAccountPending(accountA)).toEqual([recovery])
    expect(await reopened.claimAccountPending(accountA,recovery.operationId)).toEqual(recovery)
    expect(await reopened.readAccountListMappings(accountB)).toEqual([])
  }finally{await (reopened??storage).close()}
})

it('059 does not rebind a queued draft completion onto the matching existing list',async()=>{
  const {storage,list}=await fixture()
  try{
    const {parseListCreationReceipt}=await import('./e4-list-equivalence')
    const claimed=(await storage.claimAccountDraft((await storage.readAccountDraftLists(accountA))[0],true))!
    const item=createItem(list.id,'Хлеб')
    await cloudAwareItemStore(storage,accountA).saveMany([item])
    const request={accountId:accountA,localListId:list.id,remoteListId:list.id,name:list.name,
      operationId:crypto.randomUUID(),createdAt:1,mode:'delete_list' as const,confirmedMarked:false}
    await storage.queueAccountCompletion(request,true)
    const live={id:remoteId,ownerId:accountA,name:list.name,kind:list.kind,symbol:list.symbol,
      position:0,revision:3,sortMode:'recent' as const,sortRevision:0}
    const incoming={name:list.name,kind:list.kind,symbol:list.symbol}
    const receipt=parseListCreationReceipt({operation_id:claimed.operationId,conflict_operation_id:null,owner_id:accountA,
      outcome:'equivalent',incoming,candidate:{id:remoteId,...incoming,revision:3},list_id:remoteId,
      ...incoming,revision:3,position:0,sort_mode:'recent',sort_revision:0},claimed)
    expect(await storage.recordAccountDraftCreationReceipt(claimed,receipt)).toBe(true)
    const saved=(await storage.readAccountDraftLists(accountA))[0]
    await expect(storage.promoteAccountDraft(saved,live,receipt)).rejects.toThrow('Требуется сверка')
    expect(await storage.readAccountItems(accountA)).toEqual([item])
    expect(await storage.readAccountDraftLists(accountA)).toEqual([saved])
    expect(await storage.readAccountCompletionRequests(accountA)).toMatchObject([{operationId:request.operationId,remoteListId:list.id}])
    expect(await storage.readAccountPending(accountA)).toEqual([])
  }finally{await storage.close()}
})


it('059 worker retains the exact command, clears only a validated durable rejection, and retries live target read without reissuing creation',async()=>{
  for(const flag of ['VITE_CLOUD_LIST_EQUIVALENCE','VITE_LIST_INTENTS_V2','VITE_CLOUD_LIST_SYMBOLS','VITE_CLOUD_LIST_SORT','VITE_SYNC_EVENTS'])
    vi.stubEnv(flag,'true')
  const {storage,dbName,list}=await fixture()
  let reopened:ReturnType<typeof createStorage>|undefined
  try{
    const [draft]=await storage.readAccountDraftLists(accountA)
    const item=createItem(list.id,'Чай')
    await cloudAwareItemStore(storage,accountA).saveMany([item])
    const incoming={name:draft.name,kind:draft.kind,symbol:draft.symbol}
    const candidate={id:remoteId,name:draft.name,kind:'permanent' as const,symbol:'🍎',revision:4}
    const wire={operation_id:draft.operationId,conflict_operation_id:null,owner_id:accountA,
      outcome:'conflict',incoming,candidate,list_id:remoteId,name:candidate.name,kind:candidate.kind,
      symbol:candidate.symbol,position:0,revision:4,sort_mode:'recent',sort_revision:0}
    const rpc=vi.fn().mockResolvedValueOnce({data:wire,error:null})
    const maybeSingle=vi.fn()
    const from=vi.fn(()=>({select:()=>({eq:()=>({eq:()=>({is:()=>({maybeSingle})})})})}))
    const cloud={rpc,from} as unknown as Pick<SupabaseClient,'rpc'|'from'>
    expect((await syncAccountDrafts(storage,cloud,accountA,()=>true)).nameConflict).toBe(true)
    expect(rpc.mock.calls[0][0]).toBe('create_e4_list_equivalent_v2')
    const decision=await storage.queueAccountDraftCreationDecision(accountA,list.id,draft.operationId,candidate,'separate','На дачу (2)')
    rpc.mockRejectedValueOnce(new Error('Lost rejection'))
    expect((await syncAccountDrafts(storage,cloud,accountA,()=>true)).failed).toBe(true)
    await storage.close();reopened=createStorage(dbName)
    expect(await reopened.readAccountDraftLists(accountA)).toMatchObject([{creationDecision:decision}])
    rpc.mockResolvedValueOnce({data:{operation_id:decision.operationId,conflict_operation_id:draft.operationId,
      owner_id:accountA,outcome:'rejected',reason:'occupied',incoming,candidate},error:null})
    expect((await syncAccountDrafts(reopened,cloud,accountA,()=>true)).nameConflict).toBe(true)
    expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[2])
    const [review]=await reopened.readAccountDraftLists(accountA)
    expect(review.creationDecision).toBeUndefined()
    expect(review.creationConflict).toEqual({candidate,notice:'occupied'})
    expect(await reopened.readAccountItems(accountA)).toEqual([item])
    const final=await reopened.queueAccountDraftCreationDecision(accountA,list.id,draft.operationId,candidate,'keep_existing')
    const targetWire={id:remoteId,owner_id:accountA,name:candidate.name,kind:candidate.kind,
      symbol:candidate.symbol,position:0,revision:4,sort_mode:'recent',sort_revision:0}
    rpc.mockResolvedValueOnce({data:{...wire,operation_id:final.operationId,conflict_operation_id:draft.operationId,outcome:'adopted'},error:null})
    maybeSingle.mockRejectedValueOnce(new Error('Lost live read')).mockResolvedValueOnce({data:targetWire,error:null})
    expect((await syncAccountDrafts(reopened,cloud,accountA,()=>true)).failed).toBe(true)
    expect(await reopened.readAccountDraftLists(accountA)).toMatchObject([{creationReceipt:{operationId:final.operationId,outcome:'adopted'}}])
    expect((await syncAccountDrafts(reopened,cloud,accountA,()=>true)).promoted).toHaveLength(1)
    expect(rpc).toHaveBeenCalledTimes(4)
    expect(await reopened.readAccountDraftLists(accountA)).toEqual([])
    expect(await reopened.readAccountPending(accountA)).toMatchObject([{itemId:item.id,recoverEquivalent:true,afterListAdoption:true}])
  }finally{await (reopened??storage).close();vi.unstubAllEnvs()}
})
