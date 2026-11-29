import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchCloudArchive, fetchReceiptArchives, mergeVerifiedArchive } from './cloud-archive'
import type { ListIntentReceipt } from './list-intent-origin'

function fakeClient(completions: unknown[] | null, items: unknown[] | null, errorAt?: 'completions' | 'items') {
  function builder(data: unknown[] | null, error: Error | null) {
    const query = { select: vi.fn(), in: vi.fn(), eq:vi.fn(), order: vi.fn(), range: vi.fn().mockResolvedValue({ data, error }) }
    query.select.mockReturnValue(query)
    query.in.mockReturnValue(query)
    query.eq.mockReturnValue(query)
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
