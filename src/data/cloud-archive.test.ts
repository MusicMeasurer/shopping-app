import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchCloudArchive, fetchReceiptArchives, mergeVerifiedArchive } from './cloud-archive'
import type { ListIntentReceipt } from './list-intent-origin'

function fakeClient(completions: unknown[] | null, items: unknown[] | null, errorAt?: 'completions' | 'items') {
  function builder(data: unknown[] | null, error: Error | null) {
    const query = { select: vi.fn(), in: vi.fn(), eq:vi.fn(), setHeader:vi.fn(), order: vi.fn(), range: vi.fn().mockResolvedValue({ data, error }) }
    query.select.mockReturnValue(query)
    query.in.mockReturnValue(query)
    query.eq.mockReturnValue(query)
    query.setHeader.mockReturnValue(query)
    query.order.mockReturnValue(query)
    return query
  }
  const first = builder(completions, errorAt === 'completions' ? new Error('blocked') : null)
  const second = builder(items, errorAt === 'items' ? new Error('blocked') : null)
  const from = vi.fn((table: string) => table === 'e4_archive_completions' ? first : second)
  return { client: { from } as unknown as SupabaseClient, from, first, second }
}

describe('cloud archive read adapter', () => {
  it('returns immutable completion snapshots grouped by completion id', async () => {
    const { client, from } = fakeClient([
      { id: 'a', source_list_id: 'l', source_list_name: 'Продукты', completed_at: '2026-11-12T00:00:00Z' },
      { id: 'b', source_list_id: 'l', source_list_name: 'Продукты', completed_at: '2026-11-11T00:00:00Z' },
    ], [
      { completion_id: 'a', ordinal: 0, name: 'Молоко', quantity: '2.000', unit: 'л' },
      { completion_id: 'b', ordinal: 0, name: 'Хлеб', quantity: null, unit: null },
    ])
    expect(await fetchCloudArchive(client)).toEqual([
      { id: 'a', sourceListId: 'l', sourceListName: 'Продукты', completedAt: '2026-11-12T00:00:00Z', items: [{ name: 'Молоко', quantity: 2, unit: 'л', ordinal: 0 }] },
      { id: 'b', sourceListId: 'l', sourceListName: 'Продукты', completedAt: '2026-11-11T00:00:00Z', items: [{ name: 'Хлеб', quantity: null, unit: null, ordinal: 0 }] },
    ])
    expect(from).toHaveBeenCalledTimes(2)
  })
  it('does not request item records for empty archive', async () => {
    const { client, from } = fakeClient([], [])
    expect(await fetchCloudArchive(client)).toEqual([])
    expect(from).toHaveBeenCalledTimes(1)
  })
  it('fails closed when archive query is denied', async () => {
    const { client } = fakeClient(null, null, 'completions')
    await expect(fetchCloudArchive(client)).rejects.toThrow('Не удалось загрузить облачный архив')
  })
  it('does not return partial archive when item query fails', async () => {
    const { client } = fakeClient([{ id: 'a' }], null, 'items')
    await expect(fetchCloudArchive(client)).rejects.toThrow('Не удалось загрузить позиции')
  })
})

it('reads only receipt-referenced archive IDs and rejects missing or changed immutable positions',async()=>{
  const uid=()=>crypto.randomUUID(),ownerId=uid(),list=uid(),archive=uid(),item=uid(),operationId=uid()
  const completedAt='2026-11-29T22:00:00Z'
  const completion={id:archive,owner_id:ownerId,source_list_id:list,source_list_name:'Groceries',completed_at:completedAt,operation_id:operationId}
  const row={completion_id:archive,ordinal:0,source_item_id:item,name:'Milk',quantity:'2.000',unit:'l'}
  const receipt:ListIntentReceipt={operationId,state:'partial',effects:1,terminalAt:null,
    objects:[{outcome:'archived',archive_id:archive,archive_ordinal:0,item_id:item,list_id:list,
      final_snapshot:{name:'Milk',quantity:2,unit:'l'}}],lists:[],conflicts:[],decisions:[]}
  const {client,first,second}=fakeClient([completion],[row])
  const [proof]=await fetchReceiptArchives(client,receipt,ownerId,()=>true)
  expect(first.eq).toHaveBeenCalledWith('owner_id',ownerId)
  expect(first.in).toHaveBeenCalledWith('id',[archive])
  expect(second.in).toHaveBeenCalledWith('completion_id',[archive])
  expect(proof.snapshot.items).toEqual([{ordinal:0,name:'Milk',quantity:2,unit:'l'}])
  expect(mergeVerifiedArchive(proof.snapshot,{...proof.snapshot,items:[]})).toEqual(proof.snapshot)
  expect(()=>mergeVerifiedArchive(proof.snapshot,{...proof.snapshot,items:[{...proof.snapshot.items[0],name:'Changed'}]})).toThrow()
  for(const rows of [[],[{...row,source_item_id:uid()}],[{...row,name:'Changed'}],[row,row]]){
    const c=fakeClient([completion],rows)
    await expect(fetchReceiptArchives(c.client,receipt,ownerId,()=>true)).rejects.toThrow()
  }
  const foreign=fakeClient([{...completion,owner_id:uid()}],[row])
  await expect(fetchReceiptArchives(foreign.client,receipt,ownerId,()=>true)).rejects.toThrow()
})

describe('AR-8.3 scoped full archive', () => {
  const ownerId = 'account-a'
  const scope = (isCurrent = () => true) => ({ownerId,accessToken:'fixed-token',isCurrent})
  const row = {id:'archive-a',owner_id:ownerId,source_list_id:'list-a',source_list_name:'A',completed_at:'2026-12-07T00:00:00Z'}
  it('pins every completion page and item batch to the exact token and owner', async () => {
    const rows = Array.from({length:500},(_,i)=>({...row,id:'archive-'+i}))
    const f = fakeClient([],[])
    f.first.range.mockResolvedValueOnce({data:rows,error:null}).mockResolvedValueOnce({data:[row],error:null})
    const snapshots = await fetchCloudArchive(f.client,true,scope())
    expect(snapshots).toHaveLength(501)
    expect(f.first.eq).toHaveBeenCalledTimes(2)
    expect(f.first.eq).toHaveBeenCalledWith('owner_id',ownerId)
    expect(f.first.setHeader).toHaveBeenCalledTimes(2)
    expect(f.second.setHeader).toHaveBeenCalledTimes(6)
    for (const call of [...f.first.setHeader.mock.calls,...f.second.setHeader.mock.calls])
      expect(call).toEqual(['Authorization','Bearer fixed-token'])
  })
  it('rejects foreign completion and foreign item before returning any snapshots',async()=>{
    const f = fakeClient([{...row,owner_id:'account-b'}],[])
    await expect(fetchCloudArchive(f.client,true,scope())).rejects.toThrow('Владелец')
    expect(f.second.range).not.toHaveBeenCalled()
    const g = fakeClient([row],[{completion_id:'archive-b',ordinal:0,name:'B',quantity:null,unit:null}])
    await expect(fetchCloudArchive(g.client,true,scope())).rejects.toThrow('Позиция')
  })
  it('rejects a late empty response or a scope change during pagination',async()=>{
    for (const firstPage of [[],Array.from({length:500},(_,i)=>({...row,id:'archive-'+i}))]) {
      let live = true
      const f = fakeClient([],[])
      f.first.range.mockImplementationOnce(async()=>{
        if (!firstPage.length) live=false
        return {data:firstPage,error:null}
      }).mockImplementationOnce(async()=>{live=false;return {data:[],error:null}})
      await expect(fetchCloudArchive(f.client,true,scope(()=>live))).rejects.toThrow('Аккаунт изменился')
      expect(f.second.range).not.toHaveBeenCalled()
    }
  })
})
