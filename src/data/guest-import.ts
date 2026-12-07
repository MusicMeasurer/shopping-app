import type { SupabaseClient } from '@supabase/supabase-js'
import type { Storage } from './storage'
import { fetchCloudListMetadata } from './e4-cloud-list-metadata'
import { fetchCloudArchive, fetchReceiptArchives, verifyReceiptArchives, type CloudArchiveCompletion } from './cloud-archive'
import { flushScOrdinary } from './sc-ordinary-sync'
import { serializeAccountItemFlush } from './account-sync'
import { parseAccountFeedSnapshot, id, record } from './account-feed'
import { ScUpdateRequired } from './sc-ordinary-contract'
import { fetchRemoteItems } from './remote-snapshot'

export async function syncGuestImports(
  storage: Storage, client: SupabaseClient, accountId: string, isActive: () => Promise<boolean>, kind?: 'profile' | 'archive', archiveOperationId?: string,
) {
  if(storage.scOrdinary)throw new ScUpdateRequired()
  for (const batch of await storage.readGuestImports(accountId)) {
    if ((kind === 'archive' && !batch.archiveOnly) || (kind === 'profile' && batch.archiveOnly) ||
        (archiveOperationId && (!batch.archiveOnly || batch.operationId !== archiveOperationId))) continue
    if (!await isActive()) return
    const { data, error } = await client.rpc(batch.collisionMode ? 'import_e4_profile_merge' : 'import_e4_guest_profile', {
      p_operation: batch.operationId,
      p_account: accountId,
      p_snapshot: { lists: batch.lists, items: batch.items, archives: batch.archives, ...(batch.collisionMode ? { collisionMode: batch.collisionMode } : {}), ...(batch.symbolProtocol ? { symbolVersion: 1 } : {}) },
    })
    if (error) throw error
    if (!await isActive()) return
    const ids = batch.lists.map(list => data?.lists?.[list.id])
    if (ids.some(id => typeof id !== 'string'))
      throw new Error('Unconfirmed guest import')
    const lists = ids.length ? (await fetchCloudListMetadata(client, accountId)).filter(list => ids.includes(list.id)) : []
    if (lists.length !== new Set(ids).size) throw new Error('Guest import lists are missing from the verified account')
    const items = (await Promise.all(lists.map(async list => {
      const rows = []
      for (let from = 0; ; from += 500) {
        const page = await fetchRemoteItems(client, list.id, false, { from, to: from + 499 })
        rows.push(...page)
        if (page.length < 500) return rows
        if (!await isActive()) throw new Error('Transfer identity changed')
      }
    }))).flat()
    if (batch.removeSource || batch.archiveOnly) {
      const archives = await fetchCloudArchive(client, true)
      if (!Array.isArray(data?.archives) || data.archives.length !== batch.archives.length ||
          data.archives.some((id: string, index: number) => {
            const saved = archives.find(row => row.id === id)
            const source = batch.archives[index]
            return !saved || saved.sourceListName !== source.name || saved.items.length !== source.items.length ||
              source.items.some((item, ordinal) => {
                const archived = saved.items.find(row => row.ordinal === ordinal)
                return !archived || archived.name !== item.name || archived.quantity !== (item.quantity ?? null) || archived.unit !== (item.unit ?? null)
              })
          }) ||
          !Array.isArray(data?.items) || data.items.length !== batch.items.length ||
          data.items.some((id: string) => !items.some(row => row.id === id))) throw new Error('Transfer snapshot is not fully confirmed')
      if (!await isActive()) return
      if (batch.archiveOnly) {
        const confirmed = data.archives.map((id: string) => archives.find(row => row.id === id)!)
        if (new Set(data.archives).size !== batch.archives.length ||
            confirmed.some((row: typeof archives[number], index: number) => Date.parse(row.completedAt) !== batch.archives[index].completedAt))
          throw new Error('Archive transfer is not fully confirmed')
        await storage.confirmGuestImport(batch, [], [], confirmed)
        continue
      }
      await storage.cacheAccountArchive(accountId, archives)
    }
    if (!await isActive()) return
    const symbols = new Map(ids.map((id, index) => [id, batch.lists[index].symbol]))
    await storage.confirmGuestImport(batch, lists.map(list => ({ ...list, symbol: list.symbol ?? symbols.get(list.id) })), items.map(row => ({
      version: row.version,
      item: { id: row.id, listId: row.listId, name: row.name, purchased: row.purchased,
        createdAt: Date.parse(row.createdAt), quantity: row.quantity, unit: row.unit },
    })))
  }
}


/** Active transfer commands use the same sender and atomic receipt commit.
 * History is deliberately separate: historical items are not active adds. */
export async function syncScGuestImports(storage:Storage,client:Pick<SupabaseClient,'rpc'|'from'>,accountId:string,
  isActive:()=>boolean,verify:(fresh?:boolean)=>Promise<boolean>,onReconciled:()=>void=()=>{},archiveOperationId?:string){
  if(!storage.scOrdinary)throw new ScUpdateRequired()
  const check=async(fresh=false)=>{if(!isActive()||!await verify(fresh)||!isActive())throw new Error('Transfer identity changed')}
  const selected=(b:Awaited<ReturnType<Storage['readGuestImports']>>[number])=>!archiveOperationId||
    b.archiveOnly&&b.operationId===archiveOperationId
  if(!archiveOperationId){
    const pending=await storage.readGuestImports(accountId)
    if(pending.length){
      await check()
      await storage.stageScGuestImports(accountId,isActive)
    }
    await flushScOrdinary(storage,client,accountId,isActive,onReconciled)
  }
  // Serialize the history phase with ordinary receipts and Pull. The explicit
  // archive path must never claim, stage or send any unrelated operation.
  return serializeAccountItemFlush(storage,accountId,async()=>{
  if(!isActive())return
  if(archiveOperationId){
    if(!(await storage.readGuestImports(accountId)).some(selected))return
    await check()
    await storage.stageScGuestImports(accountId,isActive,archiveOperationId)
  }
  const batches=(await storage.readGuestImports(accountId)).filter(selected)
  if(!batches.length)return
  await check()
  // The exact receipt is historical proof, and a complete current account
  // snapshot confirms the read boundary. Absence after an acknowledged add
  // is a later terminal state, never permission to recreate the object.
  const activeBatches=batches.filter(b=>b.sc?.staged&&!b.sc.pending.length&&b.sc.receipts.length)
  if(activeBatches.length){
    const response=await client.rpc('snapshot_e4_account_changes',{p_account:accountId})
    if(response.error)throw response.error
    const changes=parseAccountFeedSnapshot(response.data,accountId).changes
    for(const batch of activeBatches)for(const receipt of batch.sc!.receipts){
      if(receipt.itemId&&changes.some(c=>c.entity==='item'&&c.itemId===receipt.itemId&&c.listId!==receipt.listId))
        throw new Error('Transfer item identity mismatch')
    }
    await check()
  }
  for(const batch of batches){
    if(!batch.sc?.staged||batch.sc.version!==3)throw new ScUpdateRequired()
    if(batch.sc.pending.length)throw new Error('Transfer ordinary receipts incomplete')
    const confirmed:CloudArchiveCompletion[]=[]
    for(const [index,source] of batch.archives.entries()){
      await check()
      const key=batch.sc.history[index]
      if(!key||key.sourceId!==source.id)throw new Error('Transfer history identity changed')
      const snapshot={source_key:JSON.stringify([batch.operationId,source.id]),source_list_id:key.sourceListId,
        name:source.name,completed_at:new Date(source.completedAt).toISOString(),
        items:source.items.map(item=>({name:item.name,quantity:item.quantity??null,unit:item.unit??null}))}
      const {data,error}=await client.rpc('import_sc_archive_v3',{p_account:accountId,p_protocol:3,p_operation:key.operationId,p_snapshot:snapshot})
      if(error)throw error
      const result=record(data)
      if(result.status==='update_required')throw new ScUpdateRequired()
      if(result.status!=='ok'||result.operation_id!==key.operationId||result.source_key!==snapshot.source_key)throw new Error('Invalid history receipt')
      const archiveId=id(result.archive_id)
      const expected={state:'done',exactOperationId:key.operationId,objects:snapshot.items.map((item,ordinal)=>({
        outcome:'archived',archive_id:archiveId,archive_ordinal:ordinal,list_id:key.sourceListId,item_id:null,final_snapshot:item
      }))}
      const proof=await fetchReceiptArchives(client,expected,accountId,isActive)
      const [archive]=verifyReceiptArchives(expected,accountId,proof)
      if(!archive||archive.sourceListName!==source.name||Date.parse(archive.completedAt)!==source.completedAt)
        throw new Error('Transfer historical archive mismatch')
      confirmed.push(archive)
    }
    // Admission may cover staging and reads, but source cleanup requires
    // confirmation after the final receipt and all its data have been read.
    await check(true)
    await storage.confirmGuestImport(batch,[],[],confirmed,isActive)
    onReconciled()
  }
  })
}
