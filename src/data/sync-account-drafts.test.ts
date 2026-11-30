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
